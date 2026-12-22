//! HR SQL helpers. Every query tenant_id=$1::uuid predicate +
//! RLS GUC via with_tenant (Node drizzle repos, SQL-first).
//! Row shape: to_jsonb minus tenant_id plus tenantId text;
//! money numeric renders JSON number (golden pins Decimal
//! string rendering), timestamps wall-time (golden pins Z).
use super::dto::ApiError;
use crate::tenant_middleware::TenantContext;
use axum::extract::Extension;
use ecomate_db::{AccessMode, TxOptions};
use serde_json::{Value, json};
use uuid::Uuid;

pub fn tenant(ctx: &Option<Extension<TenantContext>>) -> Result<Uuid, ApiError> {
    ctx.as_ref()
        .and_then(|Extension(c)| c.tenant_id.parse().ok())
        .ok_or_else(|| ApiError::bad("Tenant context required"))
}
pub fn ro() -> TxOptions {
    TxOptions {
        access_mode: AccessMode::ReadOnly,
        ..Default::default()
    }
}
pub fn rw() -> TxOptions {
    TxOptions::default()
}
pub fn page(p: &Option<String>, pp: &Option<String>, def: i64) -> (i64, i64) {
    let page = p
        .as_deref()
        .and_then(|s| s.parse().ok())
        .filter(|v| *v > 0)
        .unwrap_or(1);
    let per = pp
        .as_deref()
        .and_then(|s| s.parse::<i64>().ok())
        .unwrap_or(def)
        .clamp(1, 100);
    (page, per)
}
pub fn meta(total: i64, page: i64, per: i64) -> Value {
    json!({"total":total,"page":page,"perPage":per,
        "totalPages": if per>0 {(total+per-1)/per} else {0}})
}
/// JSON row expression for alias `a`.
pub fn jrow(a: &str) -> String {
    format!("((to_jsonb({a})-'tenant_id')||jsonb_build_object('tenantId',{a}.tenant_id::text))")
}
pub fn db_err(e: sqlx::Error) -> ApiError {
    if let sqlx::Error::Database(db) = &e {
        match db.code().as_deref() {
            Some("23505") => return ApiError::conflict("Unique constraint failed"),
            Some("23503") => return ApiError::conflict("Foreign key constraint failed"),
            _ => {}
        }
    }
    tracing::warn!(error=%e,"hr db error");
    ApiError(ecomate_core::error::HttpError::internal())
}
pub fn new_id() -> String {
    Uuid::new_v4().to_string()
}
/// Dhaka (UTC+6) calendar date YYYY-MM-DD for now.
pub fn dhaka_today() -> String {
    let t = time::OffsetDateTime::now_utc() + time::Duration::hours(6);
    format!("{:04}-{:02}-{:02}", t.year(), t.month() as u8, t.day())
}
/// Validate YYYY-MM-DD real date; Node parseLocalDate message.
pub fn valid_date(s: &str) -> Result<String, ApiError> {
    let bad = || ApiError::bad(format!("Invalid date '{s}'"));
    let p: Vec<&str> = s.split('-').collect();
    if p.len() != 3 || p[0].len() != 4 || p[1].len() != 2 || p[2].len() != 2 {
        return Err(bad());
    }
    let (y, m, d): (i32, u8, u8) = (
        p[0].parse().map_err(|_| bad())?,
        p[1].parse().map_err(|_| bad())?,
        p[2].parse().map_err(|_| bad())?,
    );
    let month = time::Month::try_from(m).map_err(|_| bad())?;
    time::Date::from_calendar_date(y, month, d).map_err(|_| bad())?;
    Ok(s.to_string())
}
/// Days between two YYYY-MM-DD (end-start), civil algorithm.
pub fn days_between(a: &str, b: &str) -> i64 {
    fn days(s: &str) -> i64 {
        let y: i64 = s[0..4].parse().unwrap_or(0);
        let m: i64 = s[5..7].parse().unwrap_or(1);
        let d: i64 = s[8..10].parse().unwrap_or(1);
        let y = if m <= 2 { y - 1 } else { y };
        let era = if y >= 0 { y } else { y - 399 } / 400;
        let yoe = y - era * 400;
        let mp = (m + 9) % 12;
        let doy = (153 * mp + 2) / 5 + d - 1;
        let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
        era * 146097 + doe
    }
    days(b) - days(a)
}
/// Exact decimal text from JSON number/string (no float path:
/// serde_json Number preserves source text).
pub fn dec_text(v: &Option<Value>) -> Option<String> {
    match v {
        Some(Value::Number(n)) => Some(n.to_string()),
        Some(Value::String(s)) => Some(s.clone()),
        _ => None,
    }
}
pub fn escape_like(s: &str) -> String {
    s.replace('\\', "\\\\")
        .replace('%', "\\%")
        .replace('_', "\\_")
}
/// Wall-clock HH:mm -> minutes (Node parseWallClock).
pub fn wall_minutes(v: &str) -> Result<i64, ApiError> {
    let bad = || ApiError::bad(format!("Invalid shift time '{v}' (expected HH:mm)"));
    let p: Vec<&str> = v.trim().split(':').collect();
    if p.len() != 2 {
        return Err(bad());
    }
    let h: i64 = p[0].parse().map_err(|_| bad())?;
    let m: i64 = p[1].parse().map_err(|_| bad())?;
    if h > 23 || m > 59 || h < 0 || m < 0 {
        return Err(ApiError::bad(format!("Invalid shift time '{v}'")));
    }
    Ok(h * 60 + m)
}
/// Node computeStandardMinutes + overnight.
pub fn standard_minutes(start: &str, end: &str, break_min: i64) -> Result<(i64, bool), ApiError> {
    let s = wall_minutes(start)?;
    let e = wall_minutes(end)?;
    if s == e {
        return Err(ApiError::bad(
            "startTime and endTime must differ — a shift cannot be zero-length",
        ));
    }
    let overnight = e < s;
    let span = if overnight { e + 1440 - s } else { e - s };
    let standard = span - break_min;
    if standard <= 0 {
        return Err(ApiError::bad(format!(
            "Break ({break_min}m) must be shorter than the shift span ({span}m)"
        )));
    }
    if standard >= 1440 {
        return Err(ApiError::bad("A shift cannot exceed 24 hours"));
    }
    Ok((standard, overnight))
}

#[cfg(test)]
#[allow(clippy::unwrap_used)]
mod tests {
    use super::*;
    #[test]
    fn dates_and_shift() {
        assert_eq!(days_between("2026-01-01", "2026-01-31"), 30);
        assert_eq!(days_between("2024-02-28", "2024-03-01"), 2);
        assert!(valid_date("2026-02-30").is_err());
        assert_eq!(
            standard_minutes("09:00", "17:00", 60).unwrap(),
            (420, false)
        );
        assert_eq!(standard_minutes("22:00", "06:00", 60).unwrap(), (420, true));
        assert!(standard_minutes("09:00", "09:00", 0).is_err());
    }
}
