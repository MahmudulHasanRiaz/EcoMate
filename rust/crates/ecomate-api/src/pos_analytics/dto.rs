//! DTOs + error (Node pos-analytics).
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
    pub fn forbidden(m: impl Into<String>) -> Self {
        Self(HttpError::forbidden(m))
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

/// Node PosAnalyticsQueryDto + pos-analytics-range.ts.
pub const FORMULA_VERSION: &str = "pos-analytics-v1";
pub const DATE_BASIS: &str = "payment-completion (Asia/Dhaka)";
const DAY_MS: i64 = 24 * 60 * 60 * 1000;
const DHAKA_OFFSET_MS: i64 = 6 * 60 * 60 * 1000;

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PosQuery {
    pub scope: Option<String>,
    pub preset: Option<String>,
    pub from: Option<String>,
    pub to: Option<String>,
    pub page: Option<String>,
    pub page_size: Option<String>,
    pub sort: Option<String>,
    pub order: Option<String>,
    pub showroom_id: Option<String>,
}

pub struct ValidatedQuery {
    pub scope: String,
    pub preset: String,
    pub from: Option<String>,
    pub to: Option<String>,
    pub page: i64,
    pub page_size: i64,
    pub sort: String,
    pub order: String,
}

fn is_date(s: &str) -> bool {
    let b = s.as_bytes();
    b.len() == 10
        && b[4] == b'-'
        && b[7] == b'-'
        && b.iter()
            .enumerate()
            .all(|(i, c)| i == 4 || i == 7 || c.is_ascii_digit())
}

fn int_field(v: &Option<String>, name: &str, default: i64) -> Result<i64, ApiError> {
    match v {
        None => Ok(default),
        Some(s) => {
            // @Type(() => Number) @IsInt: "1.5"/"abc" fail.
            let n: f64 = s
                .trim()
                .parse()
                .map_err(|_| ApiError::bad(format!("{name} must be an integer number")))?;
            if n.fract() != 0.0 || !n.is_finite() {
                return Err(ApiError::bad(format!("{name} must be an integer number")));
            }
            Ok(n as i64)
        }
    }
}

pub fn validate(q: &PosQuery) -> Result<ValidatedQuery, ApiError> {
    if q.showroom_id.is_some() {
        return Err(ApiError::bad(
            "showroomId is not accepted: the showroom is resolved server-side from x-pos-session-id",
        ));
    }
    let scope = q.scope.clone().unwrap_or_else(|| "showroom".into());
    if !matches!(scope.as_str(), "showroom" | "mine") {
        return Err(ApiError::bad(
            "scope must be one of the following values: showroom, mine",
        ));
    }
    let preset = q.preset.clone().unwrap_or_else(|| "today".into());
    if !matches!(
        preset.as_str(),
        "today"
            | "yesterday"
            | "last_7_days"
            | "last_30_days"
            | "this_month"
            | "previous_month"
            | "custom"
    ) {
        return Err(ApiError::bad(
            "preset must be one of the following values: today, yesterday, last_7_days, last_30_days, this_month, previous_month, custom",
        ));
    }
    if let Some(f) = &q.from
        && !is_date(f)
    {
        return Err(ApiError::bad("from must be YYYY-MM-DD"));
    }
    if let Some(t) = &q.to
        && !is_date(t)
    {
        return Err(ApiError::bad("to must be YYYY-MM-DD"));
    }
    let page = int_field(&q.page, "page", 1)?;
    if page < 1 {
        return Err(ApiError::bad("page must not be less than 1"));
    }
    let page_size = int_field(&q.page_size, "pageSize", 20)?;
    if page_size < 1 {
        return Err(ApiError::bad("pageSize must not be less than 1"));
    }
    if page_size > 100 {
        return Err(ApiError::bad("pageSize must not be greater than 100"));
    }
    let sort = q.sort.clone().unwrap_or_else(|| "reportingAt".into());
    if !matches!(sort.as_str(), "reportingAt" | "total") {
        return Err(ApiError::bad(
            "sort must be one of the following values: reportingAt, total",
        ));
    }
    let order = q.order.clone().unwrap_or_else(|| "desc".into());
    if !matches!(order.as_str(), "asc" | "desc") {
        return Err(ApiError::bad(
            "order must be one of the following values: asc, desc",
        ));
    }
    Ok(ValidatedQuery {
        scope,
        preset,
        from: q.from.clone(),
        to: q.to.clone(),
        page,
        page_size,
        sort,
        order,
    })
}

pub struct PosRange {
    pub start_ms: i64,
    pub end_ms: i64,
    pub from: String,
    pub to: String,
    #[allow(dead_code)]
    pub period_days: i64,
}

/// Days since epoch for a civil date (Howard Hinnant algorithm);
/// out-of-range day/month roll over like JS Date.UTC.
fn days_from_civil(y: i64, m: i64, d: i64) -> i64 {
    let y_adj = if m <= 2 { y - 1 } else { y };
    let era = if y_adj >= 0 { y_adj } else { y_adj - 399 } / 400;
    let yoe = y_adj - era * 400;
    let mp = (m + 9).rem_euclid(12);
    let doy = (153 * mp + 2) / 5 + d - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146_097 + doe - 719_468
}

fn dhaka_ymd(ms: i64) -> (i64, u8, u8) {
    let shifted = time::OffsetDateTime::from_unix_timestamp((ms + DHAKA_OFFSET_MS) / 1000)
        .unwrap_or(time::OffsetDateTime::UNIX_EPOCH);
    (shifted.year() as i64, shifted.month() as u8, shifted.day())
}

pub fn dhaka_date_string(ms: i64) -> String {
    let (y, m, d) = dhaka_ymd(ms);
    format!("{y:04}-{m:02}-{d:02}")
}

fn start_of_dhaka_day(ms: i64) -> i64 {
    (ms + DHAKA_OFFSET_MS).div_euclid(DAY_MS) * DAY_MS - DHAKA_OFFSET_MS
}

fn dhaka_day_start(date: &str) -> i64 {
    let y: i64 = date[0..4].parse().unwrap_or(1970);
    let m: i64 = date[5..7].parse().unwrap_or(1);
    let d: i64 = date[8..10].parse().unwrap_or(1);
    days_from_civil(y, m, d) * DAY_MS - DHAKA_OFFSET_MS
}

/// Node resolvePosRange (explicit from/to wins, custom cap 366).
pub fn resolve_range(q: &ValidatedQuery, now_ms: i64) -> Result<PosRange, ApiError> {
    let (start_ms, end_ms, from, to);
    if q.from.is_some() || q.to.is_some() {
        let (Some(f), Some(t)) = (&q.from, &q.to) else {
            return Err(ApiError::bad(
                "custom range requires both from and to (YYYY-MM-DD)",
            ));
        };
        start_ms = dhaka_day_start(f);
        end_ms = dhaka_day_start(t) + DAY_MS - 1;
        if end_ms < start_ms {
            return Err(ApiError::bad("from must not be after to"));
        }
        from = f.clone();
        to = t.clone();
    } else {
        match q.preset.as_str() {
            "today" => {
                start_ms = start_of_dhaka_day(now_ms);
                end_ms = start_ms + DAY_MS - 1;
            }
            "yesterday" => {
                start_ms = start_of_dhaka_day(now_ms - DAY_MS);
                end_ms = start_ms + DAY_MS - 1;
            }
            "last_7_days" => {
                start_ms = start_of_dhaka_day(now_ms - 6 * DAY_MS);
                end_ms = start_of_dhaka_day(now_ms) + DAY_MS - 1;
            }
            "last_30_days" => {
                start_ms = start_of_dhaka_day(now_ms - 29 * DAY_MS);
                end_ms = start_of_dhaka_day(now_ms) + DAY_MS - 1;
            }
            "this_month" => {
                let (y, m, _) = dhaka_ymd(now_ms);
                start_ms = days_from_civil(y, m as i64, 1) * DAY_MS - DHAKA_OFFSET_MS;
                end_ms = start_of_dhaka_day(now_ms) + DAY_MS - 1;
            }
            "previous_month" => {
                let (y, m, _) = dhaka_ymd(now_ms);
                let (py, pm) = if m == 1 {
                    (y - 1, 12)
                } else {
                    (y, m as i64 - 1)
                };
                start_ms = days_from_civil(py, pm, 1) * DAY_MS - DHAKA_OFFSET_MS;
                end_ms = days_from_civil(y, m as i64, 1) * DAY_MS - DHAKA_OFFSET_MS - 1;
            }
            "custom" => {
                return Err(ApiError::bad(
                    "custom preset requires both from and to (YYYY-MM-DD)",
                ));
            }
            other => return Err(ApiError::bad(format!("unknown preset: {other}"))),
        }
        from = dhaka_date_string(start_ms);
        to = dhaka_date_string(end_ms);
    }
    let period_days = ((end_ms - start_ms + 1) as f64 / DAY_MS as f64).round() as i64;
    if (q.from.is_some() || q.to.is_some()) && period_days > 366 {
        return Err(ApiError::bad(format!(
            "custom range capped at 366 days (received {period_days})"
        )));
    }
    Ok(PosRange {
        start_ms,
        end_ms,
        from,
        to,
        period_days,
    })
}

pub fn now_ms() -> i64 {
    time::OffsetDateTime::now_utc().unix_timestamp_nanos() as i64 / 1_000_000
}

/// Epoch ms -> RFC3339 ms-Z (JS Date.toISOString shape).
pub fn iso_ms(ms: i64) -> String {
    let dt = time::OffsetDateTime::from_unix_timestamp_nanos(ms as i128 * 1_000_000)
        .unwrap_or(time::OffsetDateTime::UNIX_EPOCH);
    format!(
        "{:04}-{:02}-{:02}T{:02}:{:02}:{:02}.{:03}Z",
        dt.year(),
        dt.month() as u8,
        dt.day(),
        dt.hour(),
        dt.minute(),
        dt.second(),
        dt.millisecond()
    )
}

/// Parse an RFC3339-ish timestamp from SQL to_char ms-Z output.
pub fn parse_iso_ms(s: &str) -> Option<i64> {
    // YYYY-MM-DDTHH:MM:SS.mmmZ
    if s.len() < 20 {
        return None;
    }
    let y: i64 = s[0..4].parse().ok()?;
    let mo: i64 = s[5..7].parse().ok()?;
    let d: i64 = s[8..10].parse().ok()?;
    let h: i64 = s[11..13].parse().ok()?;
    let mi: i64 = s[14..16].parse().ok()?;
    let sec: i64 = s[17..19].parse().ok()?;
    let ms: i64 = if s.len() >= 23 && &s[19..20] == "." {
        s[20..23].parse().unwrap_or(0)
    } else {
        0
    };
    Some(days_from_civil(y, mo, d) * DAY_MS + ((h * 60 + mi) * 60 + sec) * 1000 + ms)
}

pub fn round2(n: f64) -> f64 {
    (n * 100.0).round() / 100.0
}

#[cfg(test)]
mod tests {
    use super::*;
    fn q(preset: &str) -> ValidatedQuery {
        ValidatedQuery {
            scope: "showroom".into(),
            preset: preset.into(),
            from: None,
            to: None,
            page: 1,
            page_size: 20,
            sort: "reportingAt".into(),
            order: "desc".into(),
        }
    }
    #[test]
    fn range_presets_dhaka() {
        // 2026-12-22T05:00:00Z = 11:00 Dhaka same day.
        let now = parse_iso_ms("2026-12-22T05:00:00.000Z").unwrap_or(0);
        let r = resolve_range(&q("today"), now);
        assert!(r.is_ok());
        if let Ok(r) = r {
            assert_eq!(r.from, "2026-12-22");
            assert_eq!(r.to, "2026-12-22");
            assert_eq!(r.period_days, 1);
        }
        if let Ok(r) = resolve_range(&q("last_7_days"), now) {
            assert_eq!(r.from, "2026-12-16");
            assert_eq!(r.period_days, 7);
        }
        if let Ok(r) = resolve_range(&q("previous_month"), now) {
            assert_eq!(r.from, "2026-11-01");
            assert_eq!(r.to, "2026-11-30");
        }
        assert!(resolve_range(&q("custom"), now).is_err());
    }
    #[test]
    fn iso_roundtrip() {
        let ms = parse_iso_ms("2026-12-22T05:00:00.123Z").unwrap_or(0);
        assert_eq!(iso_ms(ms), "2026-12-22T05:00:00.123Z");
    }
}
