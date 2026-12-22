//! Wave 24 salary-structure set (Node payroll-drizzle
//! setSalaryStructureMoney) + Dhaka date helpers shared with
//! the payment-journal backfill repo. Exact Decimal money,
//! tenant_id = $1::uuid on every statement.

use rust_decimal::{Decimal, RoundingStrategy};
use serde_json::Value;
use sqlx::{AssertSqlSafe, PgConnection, Row};
use uuid::Uuid;

use super::dto::ApiError;
use super::repo_more::db_err;
use ecomate_core::error::HttpError;

pub(super) fn bad(m: impl Into<String>) -> ApiError {
    ApiError(HttpError::bad_request(m))
}
pub(super) fn round2(d: Decimal) -> Decimal {
    d.round_dp_with_strategy(2, RoundingStrategy::MidpointAwayFromZero)
}

/// Dhaka (UTC+6) calendar date of a UTC instant, YYYY-MM-DD.
pub(super) fn dhaka_date(utc: time::OffsetDateTime) -> (i32, u32, u32) {
    let d = utc + time::Duration::hours(6);
    (d.year(), d.month() as u32, d.day() as u32)
}
pub(super) fn fmt_date(y: i32, m: u32, d: u32) -> String {
    format!("{y:04}-{m:02}-{d:02}")
}
/// Parse a DB timestamp text (`YYYY-MM-DD HH:MM:SS[.fff]` or ISO)
/// to a UTC OffsetDateTime; date-only = midnight UTC.
pub(super) fn parse_ts(s: &str) -> Option<time::OffsetDateTime> {
    let s = s.trim().trim_end_matches('Z');
    let (date, time_part) = match s.split_once(['T', ' ']) {
        Some((d, t)) => (d, t),
        None => (s, "00:00:00"),
    };
    let mut di = date.split('-');
    let (y, mo, da) = (
        di.next()?.parse::<i32>().ok()?,
        di.next()?.parse::<u8>().ok()?,
        di.next()?.parse::<u8>().ok()?,
    );
    let t = time_part.split(['+', '-']).next().unwrap_or("00:00:00");
    let mut ti = t.split(':');
    let (h, mi, sec) = (
        ti.next().and_then(|v| v.parse::<u8>().ok()).unwrap_or(0),
        ti.next().and_then(|v| v.parse::<u8>().ok()).unwrap_or(0),
        ti.next()
            .and_then(|v| v.split('.').next()?.parse::<u8>().ok())
            .unwrap_or(0),
    );
    let date = time::Date::from_calendar_date(y, time::Month::try_from(mo).ok()?, da).ok()?;
    let tod = time::Time::from_hms(h, mi, sec).ok()?;
    Some(time::OffsetDateTime::new_utc(date, tod))
}
/// Node toDhakaDateOnly on an ISO input string -> YYYY-MM-DD.
/// Date-only stays itself; offset-bearing instants shift to Dhaka.
pub fn dhaka_date_only(raw: &str) -> Option<String> {
    let raw = raw.trim();
    if raw.len() == 10 {
        let (y, m, d) = (
            raw.get(0..4)?.parse::<i32>().ok()?,
            raw.get(5..7)?.parse::<u32>().ok()?,
            raw.get(8..10)?.parse::<u32>().ok()?,
        );
        time::Date::from_calendar_date(y, time::Month::try_from(m as u8).ok()?, d as u8).ok()?;
        return Some(fmt_date(y, m, d));
    }
    // Instant: honour explicit offset, else treat wall time as UTC.
    let parsed = time::OffsetDateTime::parse(raw, &time::format_description::well_known::Rfc3339)
        .ok()
        .or_else(|| parse_ts(raw))?;
    let (y, m, d) = dhaka_date(parsed.to_offset(time::UtcOffset::UTC));
    Some(fmt_date(y, m, d))
}
pub(super) fn prev_day(date: &str) -> String {
    let p = parse_ts(date).unwrap_or(time::OffsetDateTime::UNIX_EPOCH);
    let p = p - time::Duration::days(1);
    fmt_date(p.year(), p.month() as u32, p.day() as u32)
}

// ── Salary structure set ────────────────────────────────────────────

pub struct SalaryInput {
    pub employee_id: String,
    pub effective_from: String,
    pub amounts: [Decimal; 8], // basic, house, medical, transport, other, tax, insurance, otherDed
}

const STRUCTURE_JSON: &str = "jsonb_build_object(\
 'tenantId',s.tenant_id,'id',s.id,'employeeId',s.\"employeeId\",\
 'basicSalary',s.\"basicSalary\"::text,'houseAllowance',s.\"houseAllowance\"::text,\
 'medicalAllowance',s.\"medicalAllowance\"::text,\
 'transportAllowance',s.\"transportAllowance\"::text,\
 'otherAllowance',s.\"otherAllowance\"::text,'taxDeduction',s.\"taxDeduction\"::text,\
 'insuranceDeduction',s.\"insuranceDeduction\"::text,\
 'otherDeduction',s.\"otherDeduction\"::text,'totalEarnings',s.\"totalEarnings\"::text,\
 'totalDeductions',s.\"totalDeductions\"::text,'netSalary',s.\"netSalary\"::text,\
 'effectiveFrom',s.\"effectiveFrom\",'effectiveTo',s.\"effectiveTo\",\
 'isActive',s.\"isActive\",'createdById',s.\"createdById\",'updatedById',s.\"updatedById\",\
 'createdAt',s.\"createdAt\",'updatedAt',s.\"updatedAt\")";

/// Node setSalaryStructureMoney: employee FOR UPDATE, joining-date
/// gate, deactivate prior active (effectiveTo = day before), insert
/// new active, mirror netSalary onto Employee.salary. One tx.
pub async fn set_salary_structure(
    conn: &mut PgConnection,
    tenant_id: Uuid,
    input: &SalaryInput,
    actor_id: Option<&str>,
) -> Result<Value, ApiError> {
    let joining: Option<String> = sqlx::query_scalar(
        "SELECT e.\"joiningDate\"::text FROM \"Employee\" e \
         WHERE e.tenant_id = $1::uuid AND e.id = $2 LIMIT 1 FOR UPDATE OF e",
    )
    .bind(tenant_id)
    .bind(&input.employee_id)
    .fetch_optional(&mut *conn)
    .await
    .map_err(db_err)?;
    let Some(joining) = joining else {
        return Err(ApiError::not_found_msg(format!(
            "Employee with ID {} not found",
            input.employee_id
        )));
    };
    if input.effective_from.trim().is_empty() {
        return Err(bad("effectiveFrom is required"));
    }
    let effective_from = dhaka_date_only(&input.effective_from)
        .ok_or_else(|| bad("effectiveFrom is not a valid date"))?;
    let joining_dhaka = parse_ts(&joining)
        .map(|t| {
            let (y, m, d) = dhaka_date(t);
            fmt_date(y, m, d)
        })
        .unwrap_or_else(|| joining.get(..10).unwrap_or_default().to_string());
    if effective_from < joining_dhaka {
        return Err(bad(
            "effectiveFrom cannot be before the employee joining date",
        ));
    }
    let a: Vec<Decimal> = input.amounts.iter().map(|d| round2(*d)).collect();
    let total_earnings = round2(a[0] + a[1] + a[2] + a[3] + a[4]);
    let total_deductions = round2(a[5] + a[6] + a[7]);
    let net = round2(total_earnings - total_deductions);
    sqlx::query(
        "UPDATE \"SalaryStructure\" SET \"isActive\" = false, \
         \"effectiveTo\" = $3::timestamp, \
         \"updatedAt\" = (now() AT TIME ZONE 'UTC') \
         WHERE tenant_id = $1::uuid AND \"employeeId\" = $2 AND \"isActive\" = true",
    )
    .bind(tenant_id)
    .bind(&input.employee_id)
    .bind(prev_day(&effective_from))
    .execute(&mut *conn)
    .await
    .map_err(db_err)?;
    let id = Uuid::new_v4().to_string();
    let sql = format!(
        "INSERT INTO \"SalaryStructure\" AS s (tenant_id, id, \"employeeId\", \
         \"basicSalary\", \"houseAllowance\", \"medicalAllowance\", \
         \"transportAllowance\", \"otherAllowance\", \"taxDeduction\", \
         \"insuranceDeduction\", \"otherDeduction\", \"totalEarnings\", \
         \"totalDeductions\", \"netSalary\", \"effectiveFrom\", \"effectiveTo\", \
         \"isActive\", \"createdById\", \"createdAt\", \"updatedAt\") VALUES \
         ($1::uuid, $2, $3, $4::numeric, $5::numeric, $6::numeric, $7::numeric, \
          $8::numeric, $9::numeric, $10::numeric, $11::numeric, $12::numeric, \
          $13::numeric, $14::numeric, $15::timestamp, NULL, true, $16, \
          (now() AT TIME ZONE 'UTC'), (now() AT TIME ZONE 'UTC')) \
         RETURNING {STRUCTURE_JSON} AS j"
    );
    let row = sqlx::query(AssertSqlSafe(sql.as_str()))
        .bind(tenant_id)
        .bind(&id)
        .bind(&input.employee_id)
        .bind(a[0].to_string())
        .bind(a[1].to_string())
        .bind(a[2].to_string())
        .bind(a[3].to_string())
        .bind(a[4].to_string())
        .bind(a[5].to_string())
        .bind(a[6].to_string())
        .bind(a[7].to_string())
        .bind(total_earnings.to_string())
        .bind(total_deductions.to_string())
        .bind(net.to_string())
        .bind(&effective_from)
        .bind(actor_id)
        .fetch_one(&mut *conn)
        .await
        .map_err(db_err)?;
    sqlx::query(
        "UPDATE \"Employee\" SET salary = $3::numeric, \
         \"updatedAt\" = (now() AT TIME ZONE 'UTC') \
         WHERE tenant_id = $1::uuid AND id = $2",
    )
    .bind(tenant_id)
    .bind(&input.employee_id)
    .bind(net.to_string())
    .execute(&mut *conn)
    .await
    .map_err(db_err)?;
    Ok(row.get("j"))
}

#[cfg(test)]
#[allow(clippy::unwrap_used)]
mod tests {
    use super::*;

    #[test]
    fn dhaka_date_only_rules() {
        assert_eq!(dhaka_date_only("2026-12-01").unwrap(), "2026-12-01");
        // 19:00Z = 01:00 next day Dhaka.
        assert_eq!(
            dhaka_date_only("2026-12-01T19:00:00.000Z").unwrap(),
            "2026-12-02"
        );
        assert_eq!(
            dhaka_date_only("2026-12-01T10:00:00+06:00").unwrap(),
            "2026-12-01"
        );
        assert!(dhaka_date_only("2026-13-01").is_none());
        assert!(dhaka_date_only("nope").is_none());
    }

    #[test]
    fn prev_day_month_boundary() {
        assert_eq!(prev_day("2026-03-01"), "2026-02-28");
        assert_eq!(prev_day("2026-01-01"), "2025-12-31");
    }
}
