//! Shared employee create/update legs: DTO validation,
//! attendance-method gate, anti-escalation, identity shape,
//! shift assignment, history rows. Node EmployeesService.

use std::collections::HashMap;
use std::str::FromStr;

use ecomate_core::error::HttpError;
use ecomate_db::with_tenant;
use rust_decimal::Decimal;
use serde_json::{Value, json};
use sqlx::PgConnection;
use uuid::Uuid;

use super::central;
use super::dto::ApiError;
use super::handlers::HrState;
use super::repo;
use crate::guard::map_org_role;

pub type R<T> = Result<T, ApiError>;

pub fn bad(m: impl Into<String>) -> ApiError {
    ApiError::bad(m)
}
pub fn validation(errors: Vec<String>) -> ApiError {
    ApiError(HttpError::validation(errors))
}

pub fn str_field<'a>(body: &'a Value, key: &str) -> Option<&'a str> {
    body[key].as_str()
}

/// class-validator style checks for employee DTO fields.
/// `create` requires betterAuthUserId + joiningDate.
pub fn validate_employee_body(body: &Value, create: bool) -> R<()> {
    let mut errors = Vec::new();
    let req_str = |errors: &mut Vec<String>, key: &str| match body[key].as_str() {
        Some(v) if !v.is_empty() => {}
        _ => errors.push(format!("{key} should not be empty")),
    };
    if create {
        req_str(&mut errors, "betterAuthUserId");
        req_str(&mut errors, "joiningDate");
    }
    for key in [
        "departmentId",
        "designationId",
        "accessPresetId",
        "reportingToId",
        "profilePictureUrl",
        "notes",
        "nationality",
        "nidNumber",
        "presentAddress",
        "permanentAddress",
        "emergencyContactName",
        "emergencyContactPhone",
        "emergencyContactRelation",
        "exitReason",
        "shiftPresetId",
        "bankAccountNo",
        "bankName",
    ] {
        if !body[key].is_null() && body[key].as_str().is_none() {
            errors.push(format!("{key} must be a string"));
        }
    }
    let enum_check = |errors: &mut Vec<String>, key: &str, allowed: &[&str]| {
        if !body[key].is_null() {
            match body[key].as_str() {
                Some(v) if allowed.contains(&v) => {}
                _ => errors.push(format!(
                    "{key} must be one of the following values: {}",
                    allowed.join(", ")
                )),
            }
        }
    };
    enum_check(
        &mut errors,
        "employmentType",
        &["full_time", "part_time", "contract", "internship"],
    );
    enum_check(
        &mut errors,
        "status",
        &[
            "active",
            "inactive",
            "terminated",
            "resigned",
            "on_leave",
            "suspended",
        ],
    );
    enum_check(&mut errors, "gender", &["MALE", "FEMALE", "OTHER"]);
    enum_check(&mut errors, "attendanceMethod", &["APP", "MACHINE", "NONE"]);
    for key in ["joiningDate", "exitDate", "dateOfBirth", "confirmationDate"] {
        if let Some(v) = body[key].as_str() {
            if !v.is_empty() && dhaka_date_only(v).is_none() {
                errors.push(format!("{key} must be a valid ISO 8601 date string"));
            }
        } else if !body[key].is_null() {
            errors.push(format!("{key} must be a valid ISO 8601 date string"));
        }
    }
    if let Some(days) = body["shiftDays"].as_array() {
        for d in days {
            match d.as_i64() {
                Some(v) if (0..=6).contains(&v) => {}
                _ => errors.push("shiftDays must not be greater than 6".into()),
            }
        }
    } else if !body["shiftDays"].is_null() {
        errors.push("shiftDays must be an array".into());
    }
    if let Some(rots) = body["shiftRotations"].as_array() {
        for r in rots {
            match r["dayOfWeek"].as_i64() {
                Some(v) if (0..=6).contains(&v) => {}
                _ => errors.push("dayOfWeek must not be greater than 6".into()),
            }
            if r["shiftPresetId"].as_str().is_none() {
                errors.push("shiftPresetId must be a string".into());
            }
        }
    } else if !body["shiftRotations"].is_null() {
        errors.push("shiftRotations must be an array".into());
    }
    if create {
        if let Some(ss) = body.get("salaryStructure").filter(|v| v.is_object()) {
            for key in [
                "basicSalary",
                "houseAllowance",
                "medicalAllowance",
                "transportAllowance",
                "otherAllowance",
                "taxDeduction",
                "insuranceDeduction",
                "otherDeduction",
            ] {
                if !ss[key].is_null() {
                    match dec(&ss[key]) {
                        Some(d) if d >= Decimal::ZERO => {}
                        _ => errors.push(format!("{key} must not be less than 0")),
                    }
                }
            }
            if ss["basicSalary"].is_null() {
                errors.push("basicSalary must be a number".into());
            }
        }
        if let Some(bank) = body.get("bankAccount").filter(|v| v.is_object()) {
            for key in ["bankName", "accountNumber"] {
                match bank[key].as_str() {
                    Some(v) if !v.is_empty() => {}
                    _ => errors.push(format!("{key} should not be empty")),
                }
            }
            if !bank["accountType"].is_null()
                && !matches!(
                    bank["accountType"].as_str(),
                    Some("SAVINGS" | "CURRENT" | "OTHERS")
                )
            {
                errors.push(
                    "accountType must be one of the following values: SAVINGS, CURRENT, OTHERS"
                        .into(),
                );
            }
        }
    }
    if errors.is_empty() {
        Ok(())
    } else {
        Err(validation(errors))
    }
}

pub fn dec(v: &Value) -> Option<Decimal> {
    match v {
        Value::Number(n) => Decimal::from_str(&n.to_string()).ok(),
        Value::String(s) => Decimal::from_str(s.trim()).ok(),
        _ => None,
    }
}

/// Node toDhakaDateOnly: date-only stays; datetime shifted
/// UTC+6 then date part. Returns YYYY-MM-DD.
pub fn dhaka_date_only(v: &str) -> Option<String> {
    let v = v.trim();
    if v.len() == 10 {
        return repo::valid_date(v).ok();
    }
    // ISO datetime: parse date + time, apply offset, +6h.
    let (date, rest) = v.split_once('T')?;
    repo::valid_date(date).ok()?;
    let time_part = rest.trim_end_matches('Z');
    let (hms, offset_min) = if rest.ends_with('Z') {
        (time_part, 0i64)
    } else if let Some(idx) = time_part.rfind(['+', '-']) {
        if idx == 0 {
            (time_part, 0)
        } else {
            let off = &time_part[idx..];
            let sign = if off.starts_with('-') { -1 } else { 1 };
            let mut it = off[1..].split(':');
            let oh: i64 = it.next()?.parse().ok()?;
            let om: i64 = it.next().unwrap_or("0").parse().ok()?;
            (&time_part[..idx], sign * (oh * 60 + om))
        }
    } else {
        (time_part, 0)
    };
    let mut it = hms.split(':');
    let h: i64 = it.next()?.parse().ok()?;
    let m: i64 = it.next().unwrap_or("0").parse().ok()?;
    let total = h * 60 + m - offset_min + 360;
    let day_shift = total.div_euclid(1440);
    Some(shift_date(date, day_shift))
}

pub fn shift_date(date: &str, days: i64) -> String {
    let y: i32 = date[0..4].parse().unwrap_or(1970);
    let mo: u8 = date[5..7].parse().unwrap_or(1);
    let d: u8 = date[8..10].parse().unwrap_or(1);
    let Ok(month) = time::Month::try_from(mo) else {
        return date.to_string();
    };
    let Ok(base) = time::Date::from_calendar_date(y, month, d) else {
        return date.to_string();
    };
    let out = base + time::Duration::days(days);
    format!(
        "{:04}-{:02}-{:02}",
        out.year(),
        out.month() as u8,
        out.day()
    )
}

/// Node validateAttendanceMethod (mode default APP).
pub async fn validate_attendance_method(
    conn: &mut PgConnection,
    t: Uuid,
    method: Option<&str>,
) -> R<()> {
    let Some(method) = method else { return Ok(()) };
    let mode: Option<String> = sqlx::query_scalar(
        "SELECT mode::text FROM \"AttendanceSettings\" \
         WHERE tenant_id=$1::uuid AND id='global' LIMIT 1",
    )
    .bind(t)
    .fetch_optional(&mut *conn)
    .await
    .map_err(repo::db_err)?;
    let mode = mode.unwrap_or_else(|| "APP".into());
    if mode == "APP" && method == "MACHINE" {
        return Err(bad("MACHINE method requires system mode MACHINE or BOTH."));
    }
    if mode == "MACHINE" && method == "APP" {
        return Err(bad("APP method requires system mode APP or BOTH."));
    }
    Ok(())
}

/// Node assertNoEscalation.
pub fn assert_no_escalation(
    actor_permissions: Option<&[String]>,
    granted: &[String],
    what: &str,
) -> R<()> {
    if granted.is_empty() {
        return Ok(());
    }
    let Some(held) = actor_permissions else {
        return Ok(());
    };
    let beyond: Vec<&str> = granted
        .iter()
        .filter(|k| !held.contains(k))
        .map(String::as_str)
        .collect();
    if beyond.is_empty() {
        Ok(())
    } else {
        Err(ApiError(HttpError::forbidden(format!(
            "Cannot grant access you do not hold: {} ({what})",
            beyond.join(", ")
        ))))
    }
}

pub fn preset_permissions(v: &Value) -> Vec<String> {
    match v {
        Value::Array(a) => a
            .iter()
            .filter_map(|x| x.as_str().map(str::to_string))
            .collect(),
        Value::String(s) => serde_json::from_str::<Vec<String>>(s).unwrap_or_default(),
        _ => Vec::new(),
    }
}

/// Employee detail row (EMP_J shape) + bankAccounts +
/// salaryStructures per flags, inside caller tx.
pub async fn employee_detail(
    conn: &mut PgConnection,
    t: Uuid,
    id: &str,
    bank: bool,
    salary: bool,
) -> R<Option<Value>> {
    let sql = format!(
        "SELECT {} AS j FROM \"Employee\" e {} \
         WHERE e.tenant_id=$1::uuid AND e.id=$2",
        super::handlers::EMP_J,
        super::handlers::EMP_JOINS
    );
    let row: Option<(Value,)> = sqlx::query_as(sqlx::AssertSqlSafe(sql.as_str()))
        .bind(t)
        .bind(id)
        .fetch_optional(&mut *conn)
        .await
        .map_err(repo::db_err)?;
    let Some((mut emp,)) = row else {
        return Ok(None);
    };
    if bank {
        let sql = format!(
            "SELECT {} AS j FROM \"EmployeeBankAccount\" b \
             WHERE b.tenant_id=$1::uuid AND b.\"employeeId\"=$2 \
             ORDER BY b.\"isPrimary\" DESC, b.\"createdAt\" ASC",
            repo::jrow("b")
        );
        let rows: Vec<(Value,)> = sqlx::query_as(sqlx::AssertSqlSafe(sql.as_str()))
            .bind(t)
            .bind(id)
            .fetch_all(&mut *conn)
            .await
            .map_err(repo::db_err)?;
        emp["bankAccounts"] = json!(rows.into_iter().map(|r| r.0).collect::<Vec<_>>());
    }
    if salary {
        let sql = format!(
            "SELECT {} AS j FROM \"SalaryStructure\" ss \
             WHERE ss.tenant_id=$1::uuid AND ss.\"employeeId\"=$2 \
             ORDER BY ss.\"effectiveFrom\" DESC, ss.\"createdAt\" DESC",
            repo::jrow("ss")
        );
        let rows: Vec<(Value,)> = sqlx::query_as(sqlx::AssertSqlSafe(sql.as_str()))
            .bind(t)
            .bind(id)
            .fetch_all(&mut *conn)
            .await
            .map_err(repo::db_err)?;
        emp["salaryStructures"] = json!(rows.into_iter().map(|r| r.0).collect::<Vec<_>>());
    }
    Ok(Some(emp))
}

/// Attach Node betterAuthUser identity shape (+ reportingTo
/// name). Profile/override reads in own tx; member roles
/// fail-soft. Fallback name/email for fresh hires.
pub async fn attach_identity(
    state: &HrState,
    t: Uuid,
    mut emp: Value,
    fallback: Option<(String, String)>,
) -> R<Value> {
    let central_id = emp["betterAuthUserId"]
        .as_str()
        .unwrap_or_default()
        .to_string();
    let reporting_central = emp["reportingTo"]["betterAuthUserId"]
        .as_str()
        .map(str::to_string);
    let (cid, rid) = (central_id.clone(), reporting_central.clone());
    let (profile, overrides, reporting_name) = with_tenant(&state.db, t, repo::ro(), |conn| {
        Box::pin(async move {
            let profile: Option<(Option<String>, Option<String>, Option<String>)> = sqlx::query_as(
                "SELECT \"firstName\", \"lastName\", email FROM \"User\" \
                     WHERE tenant_id=$1::uuid AND \"betterAuthUserId\"=$2 LIMIT 1",
            )
            .bind(t)
            .bind(&cid)
            .fetch_optional(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            // DDL columns are snake_case text[] (gate-a t-z);
            // to_jsonb so sqlx decodes Value (text[] alone is
            // not JSONB-compatible), NULL array -> [].
            let overrides: Option<(Value, Value)> = sqlx::query_as(
                "SELECT COALESCE(to_jsonb(override_permissions),'[]'::jsonb), \
                 COALESCE(to_jsonb(denied_permissions),'[]'::jsonb) \
                 FROM \"user_permission_overrides\" \
                 WHERE tenant_id=$1::uuid AND \"betterAuthUserId\"=$2 LIMIT 1",
            )
            .bind(t)
            .bind(&cid)
            .fetch_optional(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            let reporting_name = match &rid {
                Some(rid) => {
                    let row: Option<(Option<String>, Option<String>)> = sqlx::query_as(
                        "SELECT \"firstName\", \"lastName\" FROM \"User\" \
                         WHERE tenant_id=$1::uuid AND \"betterAuthUserId\"=$2 LIMIT 1",
                    )
                    .bind(t)
                    .bind(rid)
                    .fetch_optional(&mut *conn)
                    .await
                    .map_err(repo::db_err)?;
                    row.map(|(f, l)| {
                        format!("{} {}", f.unwrap_or_default(), l.unwrap_or_default())
                            .trim()
                            .to_string()
                    })
                    .unwrap_or_default()
                }
                None => String::new(),
            };
            Ok::<_, ApiError>((profile, overrides, reporting_name))
        })
    })
    .await?;
    let roles: HashMap<String, String> = central::member_roles_safe(&t.to_string()).await;
    let (name, email) = match profile {
        Some((f, l, e)) => {
            let n = format!("{} {}", f.unwrap_or_default(), l.unwrap_or_default())
                .trim()
                .to_string();
            (n, e.unwrap_or_default())
        }
        None => (String::new(), String::new()),
    };
    let (fb_name, fb_email) = fallback.unwrap_or_default();
    let role = roles
        .get(&central_id)
        .and_then(|r| map_org_role(r))
        .map(|r| r.as_str().to_string())
        .unwrap_or_else(|| "employee".into());
    let (over, denied) = overrides.unwrap_or((json!([]), json!([])));
    if emp["reportingTo"].is_object() {
        emp["reportingTo"]["betterAuthUser"] = json!({"name": reporting_name});
    }
    emp["betterAuthUser"] = json!({
        "id": central_id,
        "name": if name.is_empty() { fb_name } else { name },
        "email": if email.is_empty() { fb_email } else { email },
        "role": role,
        "override_permissions": over,
        "denied_permissions": denied,
    });
    Ok(emp)
}

pub async fn insert_history(
    conn: &mut PgConnection,
    t: Uuid,
    employee_id: &str,
    field: &str,
    old: Option<&str>,
    new: Option<&str>,
    actor: Option<&str>,
) -> R<()> {
    sqlx::query(
        "INSERT INTO \"EmploymentHistory\" (tenant_id,id,\"employeeId\",field,\
         \"oldValue\",\"newValue\",\"effectiveFrom\",\"changedById\",\
         \"createdAt\",\"updatedAt\") VALUES ($1::uuid,$2,$3,$4,$5,$6,now(),$7,now(),now())",
    )
    .bind(t)
    .bind(repo::new_id())
    .bind(employee_id)
    .bind(field)
    .bind(old)
    .bind(new)
    .bind(actor)
    .execute(&mut *conn)
    .await
    .map_err(repo::db_err)?;
    Ok(())
}

/// Validate shift preset exists/active; returns name.
pub async fn shift_preset_name(conn: &mut PgConnection, t: Uuid, preset_id: &str) -> R<String> {
    let row: Option<(String, bool)> = sqlx::query_as(
        "SELECT name, \"isActive\" FROM \"ShiftPreset\" \
         WHERE tenant_id=$1::uuid AND id=$2 LIMIT 1",
    )
    .bind(t)
    .bind(preset_id)
    .fetch_optional(&mut *conn)
    .await
    .map_err(repo::db_err)?;
    let Some((name, active)) = row else {
        return Err(bad(format!("Shift preset {preset_id} does not exist")));
    };
    if !active {
        return Err(bad("That shift preset is retired and cannot be assigned"));
    }
    Ok(name)
}

pub async fn insert_shift_assignment(
    conn: &mut PgConnection,
    t: Uuid,
    employee_id: &str,
    preset_id: &str,
    day: i64,
    actor: Option<&str>,
) -> R<()> {
    sqlx::query(
        "INSERT INTO \"ShiftAssignment\" (tenant_id,id,\"employeeId\",\
         \"shiftPresetId\",\"dayOfWeek\",\"effectiveFrom\",\"effectiveTo\",\
         \"createdById\",\"createdAt\",\"updatedAt\") \
         VALUES ($1::uuid,$2,$3,$4,$5,now(),NULL,$6,now(),now())",
    )
    .bind(t)
    .bind(repo::new_id())
    .bind(employee_id)
    .bind(preset_id)
    .bind(day)
    .bind(actor)
    .execute(&mut *conn)
    .await
    .map_err(repo::db_err)?;
    Ok(())
}

/// UserProfile display name by central id (empty when absent).
pub async fn profile_name(conn: &mut PgConnection, t: Uuid, ba: Option<&str>) -> R<String> {
    let Some(ba) = ba else {
        return Ok(String::new());
    };
    let row: Option<(Option<String>, Option<String>)> = sqlx::query_as(
        "SELECT \"firstName\", \"lastName\" FROM \"User\" \
         WHERE tenant_id=$1::uuid AND \"betterAuthUserId\"=$2 LIMIT 1",
    )
    .bind(t)
    .bind(ba)
    .fetch_optional(&mut *conn)
    .await
    .map_err(repo::db_err)?;
    Ok(row
        .map(|(f, l)| {
            format!("{} {}", f.unwrap_or_default(), l.unwrap_or_default())
                .trim()
                .to_string()
        })
        .unwrap_or_default())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn dhaka_dates() {
        assert_eq!(dhaka_date_only("2026-01-15").as_deref(), Some("2026-01-15"));
        assert_eq!(
            dhaka_date_only("2026-01-15T20:00:00Z").as_deref(),
            Some("2026-01-16")
        );
        assert_eq!(
            dhaka_date_only("2026-01-15T10:00:00+06:00").as_deref(),
            Some("2026-01-15")
        );
        assert!(dhaka_date_only("2026-02-30").is_none());
    }

    #[test]
    fn overrides_sql_uses_snake_text_array_columns() {
        // DDL: override_permissions/denied_permissions text[].
        // CamelCase quoted names 42703; bare text[] cannot
        // decode into serde_json::Value.
        let src = include_str!("employee_common.rs");
        assert!(src.contains("to_jsonb(override_permissions)"));
        assert!(src.contains("to_jsonb(denied_permissions)"));
        let camel = concat!("\"override", "Permissions\"");
        assert!(!src.contains(camel));
    }
}
