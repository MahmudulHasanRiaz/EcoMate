//! DTOs + pure helpers (Node hr.controller.ts paging,
//! hr-attendance/attendance-date.ts, orders metric-contract
//! timeline predicates, tasks formatDuration).
use axum::{
    Json,
    http::StatusCode,
    response::{IntoResponse, Response},
};
use ecomate_core::error::HttpError;
use ecomate_db::DbError;
use serde_json::Value;

#[derive(Debug)]
pub struct ApiError(pub HttpError);
impl From<DbError> for ApiError {
    fn from(_: DbError) -> Self {
        Self(HttpError::internal())
    }
}
#[allow(dead_code)]
impl ApiError {
    pub fn bad(m: impl Into<String>) -> Self {
        Self(HttpError::bad_request(m))
    }
    pub fn not_found(m: impl Into<String>) -> Self {
        Self(HttpError::not_found(m))
    }
    pub fn conflict(m: impl Into<String>) -> Self {
        Self(HttpError::conflict(m))
    }
    pub fn unauthorized(m: impl Into<String>) -> Self {
        Self(HttpError::unauthorized(m))
    }
    pub fn not_implemented(m: impl Into<String>) -> Self {
        Self(HttpError::new(501, m))
    }
}
impl IntoResponse for ApiError {
    fn into_response(self) -> Response {
        let status =
            StatusCode::from_u16(self.0.status).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR);
        let ts = time::OffsetDateTime::now_utc()
            .format(&time::format_description::well_known::Rfc3339)
            .unwrap_or_else(|_| "1970-01-01T00:00:00Z".into());
        (status, Json(self.0.body("/", &ts))).into_response()
    }
}
pub type HandlerResult = Result<Json<Value>, ApiError>;

use serde::Deserialize;
use serde_json::json;

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PerfQuery {
    pub from: Option<String>,
    pub to: Option<String>,
    pub employee_id: Option<String>,
    pub department_id: Option<String>,
    pub page: Option<String>,
    pub per_page: Option<String>,
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DrillQuery {
    pub from: Option<String>,
    pub to: Option<String>,
    pub stage: Option<String>,
    pub page: Option<String>,
    pub per_page: Option<String>,
}

/// Node parseInt(v, 10) leading-integer semantics.
pub fn parse_int(v: Option<&str>) -> Option<i64> {
    let s = v?.trim_start();
    let (sign, rest) = match s.strip_prefix('-') {
        Some(r) => (-1i64, r),
        None => (1i64, s.strip_prefix('+').unwrap_or(s)),
    };
    let digits: String = rest.chars().take_while(|c| c.is_ascii_digit()).collect();
    if digits.is_empty() {
        return None;
    }
    digits.parse::<i64>().ok().map(|n| sign * n)
}

/// Controller toPage / toPerPage (cap 200).
pub fn to_page(v: Option<&str>) -> i64 {
    match parse_int(v) {
        Some(n) if n > 0 => n,
        _ => 1,
    }
}
pub fn to_per_page(v: Option<&str>) -> i64 {
    match parse_int(v) {
        Some(n) if n > 0 => n.min(200),
        _ => 20,
    }
}

/// JSON number like JS: integral floats print as integers.
pub fn num(v: f64) -> Value {
    if v.is_finite() && v.fract() == 0.0 && v.abs() < 9_007_199_254_740_992.0 {
        json!(v as i64)
    } else {
        serde_json::Number::from_f64(v).map_or(Value::Null, Value::Number)
    }
}

/// Node pct: Math.round(num/den*1000)/10, 0 when den=0.
pub fn pct(n: i64, d: i64) -> Value {
    if d > 0 {
        num(((n as f64 / d as f64) * 1000.0).round() / 10.0)
    } else {
        json!(0)
    }
}

/// Node toNumber(Decimal|string|null).
pub fn money_num(v: Option<&str>) -> Value {
    num(v.and_then(|s| s.parse::<f64>().ok()).unwrap_or(0.0))
}

/// Tasks formatDuration(totalSec).
pub fn format_duration(total_sec: f64) -> String {
    if total_sec == 0.0 {
        return "0m".into();
    }
    let h = (total_sec / 3600.0).floor() as i64;
    let m = ((total_sec % 3600.0) / 60.0).ceil() as i64;
    if h == 0 {
        format!("{m}m")
    } else {
        format!("{h}h {m}m")
    }
}

const DATE_FMT: &[time::format_description::BorrowedFormatItem<'_>] =
    time::macros::format_description!("[year]-[month]-[day]");

pub fn fmt_date(d: time::Date) -> String {
    d.format(DATE_FMT).unwrap_or_default()
}

/// dhakaStartOfDay validation: strict YYYY-MM-DD real date.
/// Node throws Error(`Invalid date 'x'`) -> unhandled 500.
pub fn parse_day(s: &str) -> Result<time::Date, ApiError> {
    let ok_shape =
        s.len() == 10 && s.as_bytes().get(4) == Some(&b'-') && s.as_bytes().get(7) == Some(&b'-');
    if !ok_shape {
        return Err(ApiError(HttpError::internal()));
    }
    time::Date::parse(s, DATE_FMT).map_err(|_| ApiError(HttpError::internal()))
}

/// Dhaka calendar today (UTC+6, no DST) + UTC month start.
/// Node monthStart uses server-local time; assumed UTC
/// (container default) — see report assumptions.
pub struct OverviewDates {
    pub today: String,
    pub yesterday: String,
    pub month_start_wall: String,
    pub today_wall: String,
    pub tomorrow_wall: String,
    pub now_wall: String,
    pub month_start_day: String,
}

pub fn overview_dates(now: time::OffsetDateTime) -> OverviewDates {
    let dhaka = now + time::Duration::hours(6);
    let today = dhaka.date();
    let yesterday = today - time::Duration::days(1);
    let tomorrow = today + time::Duration::days(1);
    let utc = now.date();
    OverviewDates {
        today: fmt_date(today),
        yesterday: fmt_date(yesterday),
        month_start_wall: format!("{:04}-{:02}-01 00:00:00", utc.year(), u8::from(utc.month())),
        today_wall: format!("{} 00:00:00", fmt_date(today)),
        tomorrow_wall: format!("{} 00:00:00", fmt_date(tomorrow)),
        now_wall: format!(
            "{} {:02}:{:02}:{:02}.{:03}",
            fmt_date(utc),
            now.hour(),
            now.minute(),
            now.second(),
            now.millisecond()
        ),
        month_start_day: format!("{}01", &fmt_date(today)[..8]),
    }
}

/// Staff/task performance date range (wall-clock binds +
/// meta from/to day strings). Defaults: UTC month start ..
/// now+1day (Node service defaults).
pub struct Range {
    pub start_wall: String,
    pub end_wall: String,
    pub from_day: String,
    pub to_day: String,
}

pub fn resolve_range(
    from: Option<&str>,
    to: Option<&str>,
    now: time::OffsetDateTime,
) -> Result<Range, ApiError> {
    let start = match from {
        Some(f) if !f.is_empty() => parse_day(f)?,
        _ => {
            let d = now.date();
            time::Date::from_calendar_date(d.year(), d.month(), 1)
                .map_err(|_| ApiError(HttpError::internal()))?
        }
    };
    let (end_wall, to_day) = match to {
        Some(t) if !t.is_empty() => {
            let d = parse_day(t)?;
            (
                format!("{} 00:00:00", fmt_date(d + time::Duration::days(1))),
                fmt_date(d),
            )
        }
        _ => {
            let end = now + time::Duration::days(1);
            let wall = format!(
                "{} {:02}:{:02}:{:02}.{:03}",
                fmt_date(end.date()),
                end.hour(),
                end.minute(),
                end.second(),
                end.millisecond()
            );
            (wall, fmt_date(now.date()))
        }
    };
    Ok(Range {
        start_wall: format!("{} 00:00:00", fmt_date(start)),
        end_wall,
        from_day: fmt_date(start),
        to_day,
    })
}

/// Timeline entry status list (non-array timeline = []).
pub fn timeline_statuses(timeline: &Value) -> Vec<(String, Option<String>)> {
    let Some(arr) = timeline.as_array() else {
        return Vec::new();
    };
    arr.iter()
        .map(|e| {
            (
                e.get("status")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_string(),
                e.get("timestamp").and_then(|t| match t {
                    Value::String(s) => Some(s.clone()),
                    Value::Number(n) => n.as_f64().map(|ms| ms.to_string()),
                    _ => None,
                }),
            )
        })
        .collect()
}

fn parseable_ts(ts: &str) -> bool {
    // JS new Date(): ISO strings and epoch-ms numbers parse.
    if ts.parse::<f64>().is_ok() {
        return true;
    }
    time::OffsetDateTime::parse(ts, &time::format_description::well_known::Rfc3339).is_ok()
        || ts.get(..10).is_some_and(|d| parse_day(d).is_ok())
}

/// metric-contract findDeliveredTransition existence: a
/// 'Delivered' entry with a parseable timestamp.
pub fn has_delivered_transition(timeline: &Value) -> bool {
    timeline_statuses(timeline)
        .iter()
        .any(|(s, ts)| s == "Delivered" && ts.as_deref().is_some_and(parseable_ts))
}

/// metric-contract resolveReturn.hasReturn: any
/// Returned/Damaged entry (dated or not).
pub fn has_return(timeline: &Value) -> bool {
    timeline_statuses(timeline)
        .iter()
        .any(|(s, _)| s == "Returned" || s == "Damaged")
}

pub fn timeline_has(timeline: &Value, status: &str) -> bool {
    timeline_statuses(timeline).iter().any(|(s, _)| s == status)
}

/// Backfill actionForStatus.
pub fn action_for_status(status: Option<&str>) -> &'static str {
    match status {
        Some("Confirmed") => "confirmed",
        Some("Delivered") => "delivered",
        Some("Returned" | "Damaged") => "returned",
        Some("Cancelled") => "cancelled",
        _ => "status_change",
    }
}

pub const NON_STAFF_ACTORS: [&str; 5] = ["Customer", "customer", "system", "reconcile", "Guest"];

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn paging() {
        assert_eq!(to_page(Some("3x")), 3);
        assert_eq!(to_page(Some("0")), 1);
        assert_eq!(to_page(None), 1);
        assert_eq!(to_per_page(Some("100000")), 200);
        assert_eq!(to_per_page(Some("-5")), 20);
    }
    #[test]
    fn durations_and_pct() {
        assert_eq!(format_duration(0.0), "0m");
        assert_eq!(format_duration(61.0), "2m");
        assert_eq!(format_duration(3661.0), "1h 2m");
        assert_eq!(pct(1, 3), json!(33.3));
        assert_eq!(pct(1, 0), json!(0));
        assert_eq!(num(100.0), json!(100));
    }
    #[test]
    fn timeline_predicates() {
        let tl = json!([
            {"status":"Confirmed","timestamp":"2026-01-01T00:00:00.000Z"},
            {"status":"Delivered","timestamp":"junk"},
            {"status":"Returned","timestamp":"junk"}
        ]);
        assert!(!has_delivered_transition(&tl));
        assert!(has_return(&tl));
        assert!(timeline_has(&tl, "Confirmed"));
        let tl2 = json!([{"status":"Delivered","timestamp":"2026-01-02T00:00:00Z"}]);
        assert!(has_delivered_transition(&tl2));
        assert_eq!(action_for_status(Some("Damaged")), "returned");
        assert_eq!(action_for_status(None), "status_change");
    }
    #[test]
    fn day_validation() {
        assert!(parse_day("2026-02-28").is_ok());
        assert!(parse_day("2026-02-30").is_err());
        assert!(parse_day("28-02-2026").is_err());
    }
}
