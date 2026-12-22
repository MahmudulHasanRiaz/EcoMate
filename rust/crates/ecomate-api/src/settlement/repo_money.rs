//! Wave 14: CommissionRuleV2 create/update/active/end writes.
//! Node: commission-rules.service.ts validate/assertNoOverlap/
//! endNow + commissions-drizzle.repository.ts createRuleV2/
//! updateRuleV2/setRuleV2Active/endRuleV2Now (fetched main).
//! One write tx per call (caller with_tenant); tenant_id=$1::uuid
//! on every table; money bound ::numeric from exact Decimal text.
//! Validity windows are Dhaka days (commission-dates.ts): date-only
//! from = 00:00+06, to = 23:59:59.999+06, stored as UTC wall
//! timestamp; explicit instants pass through converted to UTC wall.
//!
//! Deliberate divergences from Node drizzle bugs (intended
//! semantics, service layer agrees): update overlap check excludes
//! the rule itself and honours merged isActive (Node validateV2 is
//! called with neither, so any PATCH of an active rule self-clashes);
//! null valueBasis/purpose/amountType/amount/isActive on PATCH keep
//! the existing value instead of writing NULL.

use ecomate_core::error::HttpError;
use ecomate_domain::settlement::COMMISSIONABLE_PURPOSES;
use rust_decimal::Decimal;
use serde_json::Value;
use sqlx::{PgConnection, Row};
use uuid::Uuid;

use super::dto::ApiError;
use super::repo::{db_err, get_rule_v2};

pub(super) const OVERLAP_MSG: &str = "This employee already has an active commission rule \
    for that action. Edit or deactivate the existing rule instead of adding a second one.";

fn bad(msg: impl Into<String>) -> ApiError {
    ApiError::bad(msg)
}
fn not_found(msg: &str) -> ApiError {
    ApiError(HttpError::not_found(msg.to_string()))
}
fn conflict(msg: &str) -> ApiError {
    ApiError(HttpError::conflict(msg.to_string()))
}

/// 23505 (partial unique active index) -> Node conflict message.
fn write_err(e: sqlx::Error, unique_msg: &str) -> ApiError {
    if e.as_database_error().and_then(|d| d.code()).as_deref() == Some("23505") {
        conflict(unique_msg)
    } else {
        db_err(e)
    }
}

// ── Dhaka-day / instant normalisation (commission-dates.ts) ──

fn days_from_civil(y: i64, m: i64, d: i64) -> i64 {
    let y = if m <= 2 { y - 1 } else { y };
    let era = if y >= 0 { y } else { y - 399 } / 400;
    let yoe = y - era * 400;
    let mp = (m + 9) % 12;
    let doy = (153 * mp + 2) / 5 + d - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146_097 + doe - 719_468
}

fn civil_from_days(z: i64) -> (i64, i64, i64) {
    let z = z + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let y = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    (if m <= 2 { y + 1 } else { y }, m, d)
}

fn parse_date_only(s: &str) -> Option<(i64, i64, i64)> {
    let b = s.as_bytes();
    if b.len() != 10 || b[4] != b'-' || b[7] != b'-' {
        return None;
    }
    let num = |a: usize, n: usize| s.get(a..a + n)?.parse::<i64>().ok();
    let (y, m, d) = (num(0, 4)?, num(5, 2)?, num(8, 2)?);
    if !(1..=12).contains(&m) || !(1..=31).contains(&d) {
        return None;
    }
    // Round-trip rejects calendar-invalid dates (2026-02-31).
    (civil_from_days(days_from_civil(y, m, d)) == (y, m, d)).then_some((y, m, d))
}

fn wall(y: i64, m: i64, d: i64, hms: &str) -> String {
    format!("{y:04}-{m:02}-{d:02} {hms}")
}

/// Normalize an effective bound to UTC wall `YYYY-MM-DD HH:MM:SS.mmm`.
/// `end` selects Dhaka end-of-day for date-only input.
pub(super) fn normalize_bound(raw: &str, end: bool, field: &str) -> Result<String, ApiError> {
    let s = raw.trim();
    if let Some((y, m, d)) = parse_date_only(s) {
        return Ok(if end {
            wall(y, m, d, "17:59:59.999") // 23:59:59.999+06
        } else {
            let (py, pm, pd) = civil_from_days(days_from_civil(y, m, d) - 1);
            wall(py, pm, pd, "18:00:00.000") // 00:00:00+06 previous UTC day
        });
    }
    // Explicit instant with offset/Z: exact, converted to UTC wall.
    if let Ok(t) = time::OffsetDateTime::parse(s, &time::format_description::well_known::Rfc3339) {
        let u = t.to_offset(time::UtcOffset::UTC);
        return Ok(format!(
            "{:04}-{:02}-{:02} {:02}:{:02}:{:02}.{:03}",
            u.year(),
            u8::from(u.month()),
            u.day(),
            u.hour(),
            u.minute(),
            u.second(),
            u.millisecond()
        ));
    }
    // Naive ISO datetime: Node new Date() reads it as server-local;
    // containers run UTC, so keep the wall as-is (validated shape).
    let (date, time_part) = s
        .split_once(['T', ' '])
        .ok_or_else(|| bad(format!("{field} must be a valid ISO 8601 date string")))?;
    let (y, m, d) = parse_date_only(date)
        .ok_or_else(|| bad(format!("{field} must be a valid ISO 8601 date string")))?;
    let mut it = time_part.split(':');
    let (hh, mm) = (it.next(), it.next());
    let sec = it.next().unwrap_or("00");
    let (ss, ms) = match sec.split_once('.') {
        Some((a, b)) if b.bytes().all(|c| c.is_ascii_digit()) => {
            (a, format!("{:0<3}", &b[..b.len().min(3)]))
        }
        Some(_) => return Err(bad(format!("{field} must be a valid ISO 8601 date string"))),
        None => (sec, "000".to_string()),
    };
    let valid = |v: Option<&str>, max: i64| {
        v.and_then(|x| x.parse::<i64>().ok())
            .is_some_and(|x| (0..=max).contains(&x))
    };
    if !valid(hh, 23) || !valid(mm, 59) || !valid(Some(ss), 60) || it.next().is_some() {
        return Err(bad(format!("{field} must be a valid ISO 8601 date string")));
    }
    Ok(wall(
        y,
        m,
        d,
        &format!(
            "{:02}:{:02}:{:02}.{ms}",
            hh.unwrap_or("0").parse::<i64>().unwrap_or(0),
            mm.unwrap_or("0").parse::<i64>().unwrap_or(0),
            ss.parse::<i64>().unwrap_or(0)
        ),
    ))
}

/// End-of-current-Dhaka-day as UTC wall (Node endNow).
fn dhaka_today_end_wall() -> String {
    let dhaka = time::OffsetDateTime::now_utc() + time::Duration::hours(6);
    wall(
        dhaka.year() as i64,
        u8::from(dhaka.month()) as i64,
        dhaka.day() as i64,
        "17:59:59.999",
    )
}

// ── Input shapes (handler-parsed, exact money) ──

/// Fully-resolved rule fields for validation/write.
pub struct RuleV2Fields {
    pub employee_id: String,
    pub name: Option<String>,
    pub purpose: String,
    pub amount_type: String,
    pub amount: Decimal,
    pub value_basis: String,
    pub min_order_amount: Option<Decimal>,
    pub cap_per_order: Option<Decimal>,
    pub minimum_count: Option<i64>,
    pub threshold_period: Option<String>,
    /// Raw effectiveFrom input (normalized in repo).
    pub effective_from: Option<String>,
    /// Raw effectiveTo input (normalized in repo).
    pub effective_to: Option<String>,
    pub is_active: bool,
}

/// PATCH input: None = absent/keep, Some(None) = explicit null.
#[derive(Default)]
pub struct RuleV2Patch {
    pub name: Option<Option<String>>,
    pub purpose: Option<String>,
    pub amount_type: Option<String>,
    pub amount: Option<Decimal>,
    pub value_basis: Option<String>,
    pub min_order_amount: Option<Option<Decimal>>,
    pub cap_per_order: Option<Option<Decimal>>,
    pub minimum_count: Option<Option<i64>>,
    pub threshold_period: Option<Option<String>>,
    pub effective_from: Option<Option<String>>,
    pub effective_to: Option<Option<String>>,
    pub is_active: Option<bool>,
}

struct Existing {
    fields: RuleV2Fields,
    /// Stored UTC walls (already normalized; merge must not re-shift).
    from_wall: Option<String>,
    to_wall: Option<String>,
}

async fn existing_rule(
    conn: &mut PgConnection,
    tenant_id: Uuid,
    id: &str,
    for_update: bool,
) -> Result<Option<Existing>, ApiError> {
    let sql = format!(
        "SELECT \"employeeId\", name, purpose, \"amountType\"::text AS \"amountType\", \
         amount::text AS amount, \"valueBasis\", \"minOrderAmount\"::text AS \"minOrderAmount\", \
         \"capPerOrder\"::text AS \"capPerOrder\", \"minimumCount\", \"thresholdPeriod\", \
         to_char(\"effectiveFrom\",'YYYY-MM-DD HH24:MI:SS.MS') AS \"effectiveFrom\", \
         to_char(\"effectiveTo\",'YYYY-MM-DD HH24:MI:SS.MS') AS \"effectiveTo\", \"isActive\" \
         FROM \"CommissionRuleV2\" WHERE tenant_id = $1::uuid AND id = $2 LIMIT 1{}",
        if for_update { " FOR UPDATE" } else { "" }
    );
    let row = sqlx::query(sqlx::AssertSqlSafe(sql.as_str()))
        .bind(tenant_id)
        .bind(id)
        .fetch_optional(&mut *conn)
        .await
        .map_err(db_err)?;
    let Some(r) = row else { return Ok(None) };
    let dec = |col: &str| {
        r.get::<Option<String>, _>(col)
            .and_then(|s| s.parse::<Decimal>().ok())
    };
    Ok(Some(Existing {
        from_wall: r.get("effectiveFrom"),
        to_wall: r.get("effectiveTo"),
        fields: RuleV2Fields {
            employee_id: r.get("employeeId"),
            name: r.get("name"),
            purpose: r.get("purpose"),
            amount_type: r.get("amountType"),
            amount: dec("amount").unwrap_or(Decimal::ZERO),
            value_basis: r
                .get::<Option<String>, _>("valueBasis")
                .unwrap_or_else(|| "order_total".to_string()),
            min_order_amount: dec("minOrderAmount"),
            cap_per_order: dec("capPerOrder"),
            minimum_count: r.get("minimumCount"),
            threshold_period: r.get("thresholdPeriod"),
            effective_from: None,
            effective_to: None,
            is_active: r.get("isActive"),
        },
    }))
}

/// Node assertNoOverlap: active same employee+purpose, inclusive
/// windows, null bound unbounded. Candidate rows locked FOR UPDATE
/// so concurrent creates/activations serialize on the clash set;
/// the partial unique index remains the backstop (23505 mapped).
async fn assert_no_overlap(
    conn: &mut PgConnection,
    tenant_id: Uuid,
    employee_id: &str,
    purpose: &str,
    exclude_id: Option<&str>,
    from_wall: Option<&str>,
    to_wall: Option<&str>,
) -> Result<(), ApiError> {
    let rows = sqlx::query(
        "SELECT to_char(\"effectiveFrom\",'YYYY-MM-DD HH24:MI:SS.MS') AS f, \
         to_char(\"effectiveTo\",'YYYY-MM-DD HH24:MI:SS.MS') AS t \
         FROM \"CommissionRuleV2\" WHERE tenant_id = $1::uuid AND \"employeeId\" = $2 \
         AND purpose = $3 AND \"isActive\" = true \
         AND ($4::text IS NULL OR id <> $4) FOR UPDATE",
    )
    .bind(tenant_id)
    .bind(employee_id)
    .bind(purpose)
    .bind(exclude_id)
    .fetch_all(&mut *conn)
    .await
    .map_err(db_err)?;
    // Wall strings sort lexicographically = chronologically.
    let clash = rows.iter().any(|r| {
        let (f, t) = (
            r.get::<Option<String>, _>("f"),
            r.get::<Option<String>, _>("t"),
        );
        (from_wall.is_none() || t.is_none() || from_wall <= t.as_deref())
            && (to_wall.is_none() || f.is_none() || to_wall >= f.as_deref())
    });
    if clash {
        return Err(conflict(OVERLAP_MSG));
    }
    Ok(())
}

/// Node validate() order + messages. Returns normalized walls.
async fn validate(
    conn: &mut PgConnection,
    tenant_id: Uuid,
    f: &RuleV2Fields,
    from_wall: Option<String>,
    to_wall: Option<String>,
    exclude_id: Option<&str>,
) -> Result<(Option<String>, Option<String>), ApiError> {
    if f.employee_id.is_empty() {
        return Err(bad("Employee is required"));
    }
    let employee: Option<i64> = sqlx::query_scalar(
        "SELECT 1::bigint FROM \"Employee\" WHERE tenant_id = $1::uuid AND id = $2 LIMIT 1",
    )
    .bind(tenant_id)
    .bind(&f.employee_id)
    .fetch_optional(&mut *conn)
    .await
    .map_err(db_err)?;
    if employee.is_none() {
        return Err(not_found("Employee not found"));
    }
    if !COMMISSIONABLE_PURPOSES.contains(&f.purpose.as_str()) {
        return Err(bad(format!(
            "Commission action must be one of: {}",
            COMMISSIONABLE_PURPOSES.join(", ")
        )));
    }
    let status: Option<i64> = sqlx::query_scalar(
        "SELECT 1::bigint FROM \"OrderStatus\" WHERE tenant_id = $1::uuid AND name = $2 LIMIT 1",
    )
    .bind(tenant_id)
    .bind(&f.purpose)
    .fetch_optional(&mut *conn)
    .await
    .map_err(db_err)?;
    if status.is_none() {
        return Err(bad(format!(
            "'{}' is not an order status in this installation.",
            f.purpose
        )));
    }
    if f.amount <= Decimal::ZERO {
        return Err(bad("Commission amount must be greater than zero"));
    }
    if f.amount_type == "percent" && f.amount > Decimal::from(100) {
        return Err(bad("Percentage cannot exceed 100"));
    }
    if !matches!(f.value_basis.as_str(), "order_total" | "subtotal") {
        return Err(bad("Value basis must be one of: order_total, subtotal"));
    }
    match (f.minimum_count, f.threshold_period.as_deref()) {
        (Some(_), None) => return Err(bad("A minimum count requires a period")),
        (None, Some(_)) => return Err(bad("A period requires a minimum count")),
        (Some(min), Some(period)) => {
            if min <= 0 {
                return Err(bad("Minimum count must be a positive whole number"));
            }
            if !matches!(period, "daily" | "weekly" | "monthly" | "yearly") {
                return Err(bad("Period must be one of: daily, weekly, monthly, yearly"));
            }
        }
        (None, None) => {}
    }
    for (label, v) in [
        ("Minimum order amount", f.min_order_amount),
        ("Cap per order", f.cap_per_order),
    ] {
        if v.is_some_and(|x| x < Decimal::ZERO) {
            return Err(bad(format!("{label} cannot be negative")));
        }
    }
    if let (Some(from), Some(to)) = (&from_wall, &to_wall)
        && to < from
    {
        return Err(bad("End date cannot be before the start date"));
    }
    if f.is_active {
        assert_no_overlap(
            conn,
            tenant_id,
            &f.employee_id,
            &f.purpose,
            exclude_id,
            from_wall.as_deref(),
            to_wall.as_deref(),
        )
        .await?;
    }
    Ok((from_wall, to_wall))
}

fn normalize_pair(f: &RuleV2Fields) -> Result<(Option<String>, Option<String>), ApiError> {
    Ok((
        f.effective_from
            .as_deref()
            .map(|s| normalize_bound(s, false, "effectiveFrom"))
            .transpose()?,
        f.effective_to
            .as_deref()
            .map(|s| normalize_bound(s, true, "effectiveTo"))
            .transpose()?,
    ))
}

async fn response(conn: &mut PgConnection, tenant_id: Uuid, id: &str) -> Result<Value, ApiError> {
    get_rule_v2(conn, tenant_id, id)
        .await?
        .ok_or_else(|| not_found("Commission rule not found"))
}

/// POST /api/hr/commissions/v2/rules. createdById stays NULL,
/// matching Node drizzle insert (controller actor is dropped there).
pub async fn create_rule_v2(
    conn: &mut PgConnection,
    tenant_id: Uuid,
    f: &RuleV2Fields,
) -> Result<Value, ApiError> {
    let (from, to) = normalize_pair(f)?;
    let (from, to) = validate(conn, tenant_id, f, from, to, None).await?;
    let id = Uuid::new_v4().to_string();
    sqlx::query(
        "INSERT INTO \"CommissionRuleV2\" (tenant_id,id,\"employeeId\",name,purpose,\
         \"amountType\",amount,\"valueBasis\",\"minOrderAmount\",\"capPerOrder\",\
         \"minimumCount\",\"thresholdPeriod\",\"effectiveFrom\",\"effectiveTo\",\"isActive\",\
         \"createdById\",\"createdAt\",\"updatedAt\") \
         VALUES ($1::uuid,$2,$3,$4,$5,$6::\"CommissionAmountType\",$7::numeric,$8,\
         $9::numeric,$10::numeric,$11,$12,$13::timestamp,$14::timestamp,$15,NULL,\
         (now() AT TIME ZONE 'UTC'),(now() AT TIME ZONE 'UTC'))",
    )
    .bind(tenant_id)
    .bind(&id)
    .bind(&f.employee_id)
    .bind(&f.name)
    .bind(&f.purpose)
    .bind(&f.amount_type)
    .bind(f.amount.to_string())
    .bind(&f.value_basis)
    .bind(f.min_order_amount.map(|d| d.to_string()))
    .bind(f.cap_per_order.map(|d| d.to_string()))
    .bind(f.minimum_count)
    .bind(&f.threshold_period)
    .bind(&from)
    .bind(&to)
    .bind(f.is_active)
    .execute(&mut *conn)
    .await
    .map_err(|e| {
        write_err(
            e,
            "An active rule for this employee and action already exists. \
             Deactivate it or give the new rule a different validity window.",
        )
    })?;
    response(conn, tenant_id, &id).await
}

/// PATCH /api/hr/commissions/v2/rules/:id — merged validation,
/// then one conditional-shape UPDATE of the merged row (repeating
/// the same PATCH is a no-op apart from updatedAt, as Node).
pub async fn update_rule_v2(
    conn: &mut PgConnection,
    tenant_id: Uuid,
    id: &str,
    patch: &RuleV2Patch,
) -> Result<Value, ApiError> {
    let existing = existing_rule(conn, tenant_id, id, true)
        .await?
        .ok_or_else(|| not_found("Commission rule not found"))?;
    let e = &existing.fields;
    let merged = RuleV2Fields {
        employee_id: e.employee_id.clone(),
        name: patch.name.clone().unwrap_or_else(|| e.name.clone()),
        purpose: patch.purpose.clone().unwrap_or_else(|| e.purpose.clone()),
        amount_type: patch
            .amount_type
            .clone()
            .unwrap_or_else(|| e.amount_type.clone()),
        amount: patch.amount.unwrap_or(e.amount),
        value_basis: patch
            .value_basis
            .clone()
            .unwrap_or_else(|| e.value_basis.clone()),
        min_order_amount: patch.min_order_amount.unwrap_or(e.min_order_amount),
        cap_per_order: patch.cap_per_order.unwrap_or(e.cap_per_order),
        minimum_count: patch.minimum_count.unwrap_or(e.minimum_count),
        threshold_period: patch
            .threshold_period
            .clone()
            .unwrap_or_else(|| e.threshold_period.clone()),
        effective_from: None,
        effective_to: None,
        is_active: patch.is_active.unwrap_or(e.is_active),
    };
    // Absent bound keeps the stored wall verbatim; present bound
    // (incl. null-clear) is normalized from the raw input.
    let from = match &patch.effective_from {
        None => existing.from_wall.clone(),
        Some(None) => None,
        Some(Some(raw)) => Some(normalize_bound(raw, false, "effectiveFrom")?),
    };
    let to = match &patch.effective_to {
        None => existing.to_wall.clone(),
        Some(None) => None,
        Some(Some(raw)) => Some(normalize_bound(raw, true, "effectiveTo")?),
    };
    let (from, to) = validate(conn, tenant_id, &merged, from, to, Some(id)).await?;
    sqlx::query(
        "UPDATE \"CommissionRuleV2\" SET name = $3, purpose = $4, \
         \"amountType\" = $5::\"CommissionAmountType\", amount = $6::numeric, \
         \"valueBasis\" = $7, \"minOrderAmount\" = $8::numeric, \
         \"capPerOrder\" = $9::numeric, \"minimumCount\" = $10, \
         \"thresholdPeriod\" = $11, \"effectiveFrom\" = $12::timestamp, \
         \"effectiveTo\" = $13::timestamp, \"isActive\" = $14, \
         \"updatedAt\" = (now() AT TIME ZONE 'UTC') \
         WHERE tenant_id = $1::uuid AND id = $2",
    )
    .bind(tenant_id)
    .bind(id)
    .bind(&merged.name)
    .bind(&merged.purpose)
    .bind(&merged.amount_type)
    .bind(merged.amount.to_string())
    .bind(&merged.value_basis)
    .bind(merged.min_order_amount.map(|d| d.to_string()))
    .bind(merged.cap_per_order.map(|d| d.to_string()))
    .bind(merged.minimum_count)
    .bind(&merged.threshold_period)
    .bind(&from)
    .bind(&to)
    .bind(merged.is_active)
    .execute(&mut *conn)
    .await
    .map_err(|e| {
        write_err(
            e,
            "Another active rule for this employee and action already covers part of that period.",
        )
    })?;
    response(conn, tenant_id, id).await
}

/// POST /api/hr/commissions/v2/rules/:id/active — idempotent:
/// already in the desired state returns current row untouched;
/// activating re-checks overlap (excluding self) under row lock.
pub async fn set_rule_v2_active(
    conn: &mut PgConnection,
    tenant_id: Uuid,
    id: &str,
    is_active: bool,
) -> Result<Value, ApiError> {
    let existing = existing_rule(conn, tenant_id, id, true)
        .await?
        .ok_or_else(|| not_found("Commission rule not found"))?;
    if existing.fields.is_active == is_active {
        return response(conn, tenant_id, id).await;
    }
    if is_active {
        assert_no_overlap(
            conn,
            tenant_id,
            &existing.fields.employee_id,
            &existing.fields.purpose,
            Some(id),
            existing.from_wall.as_deref(),
            existing.to_wall.as_deref(),
        )
        .await?;
    }
    sqlx::query(
        "UPDATE \"CommissionRuleV2\" SET \"isActive\" = $3, \
         \"updatedAt\" = (now() AT TIME ZONE 'UTC') \
         WHERE tenant_id = $1::uuid AND id = $2 AND \"isActive\" <> $3",
    )
    .bind(tenant_id)
    .bind(id)
    .bind(is_active)
    .execute(&mut *conn)
    .await
    .map_err(|e| write_err(e, OVERLAP_MSG))?;
    response(conn, tenant_id, id).await
}

/// POST /api/hr/commissions/v2/rules/:id/end — closes the window
/// at end of today (Dhaka); already-ended is an idempotent no-op
/// returning the current row (Node endNow). isActive untouched.
pub async fn end_rule_v2(
    conn: &mut PgConnection,
    tenant_id: Uuid,
    id: &str,
) -> Result<Value, ApiError> {
    let existing = existing_rule(conn, tenant_id, id, true)
        .await?
        .ok_or_else(|| not_found("Commission rule not found"))?;
    if existing.to_wall.is_some() {
        return response(conn, tenant_id, id).await;
    }
    sqlx::query(
        "UPDATE \"CommissionRuleV2\" SET \"effectiveTo\" = $3::timestamp, \
         \"updatedAt\" = (now() AT TIME ZONE 'UTC') \
         WHERE tenant_id = $1::uuid AND id = $2 AND \"effectiveTo\" IS NULL",
    )
    .bind(tenant_id)
    .bind(id)
    .bind(dhaka_today_end_wall())
    .execute(&mut *conn)
    .await
    .map_err(db_err)?;
    response(conn, tenant_id, id).await
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]
mod tests {
    use super::*;

    #[test]
    fn date_only_dhaka_bounds() {
        assert_eq!(
            normalize_bound("2026-11-01", false, "effectiveFrom").unwrap(),
            "2026-10-31 18:00:00.000"
        );
        assert_eq!(
            normalize_bound("2026-11-01", true, "effectiveTo").unwrap(),
            "2026-11-01 17:59:59.999"
        );
        assert!(normalize_bound("2026-02-31", false, "effectiveFrom").is_err());
    }

    #[test]
    fn instant_passthrough_utc() {
        assert_eq!(
            normalize_bound("2026-11-01T10:00:00+06:00", false, "effectiveFrom").unwrap(),
            "2026-11-01 04:00:00.000"
        );
        assert_eq!(
            normalize_bound("2026-11-01T10:00:00.5Z", true, "effectiveTo").unwrap(),
            "2026-11-01 10:00:00.500"
        );
    }
}
