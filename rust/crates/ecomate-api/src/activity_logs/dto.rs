//! DTOs + error (departments shape).
use axum::{
    Json,
    http::StatusCode,
    response::{IntoResponse, Response},
};
use ecomate_core::error::HttpError;
use ecomate_db::DbError;
use serde::Deserialize;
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
    pub fn internal() -> Self {
        Self(HttpError::internal())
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

/// Outer None = absent (Node undefined), Some(None) = explicit null,
/// Some(Some(v)) = value. Node strips undefined, binds null.
#[allow(dead_code)]
pub(crate) fn de_present<'de, D, T>(d: D) -> Result<Option<Option<T>>, D::Error>
where
    D: serde::Deserializer<'de>,
    T: Deserialize<'de>,
{
    Ok(Some(Option::<T>::deserialize(d)?))
}

/// JS parseInt: leading signed integer, else None (NaN).
/// Empty string is falsy in Node controllers -> default.
#[allow(dead_code)]
pub fn parse_int_js(v: Option<&str>, default: i64) -> Option<i64> {
    let s = match v {
        None | Some("") => return Some(default),
        Some(s) => s.trim_start(),
    };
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

// ---- class-validator-shaped checks over a JSON body ----
#[allow(dead_code)]
pub fn field<'a>(b: &'a Value, k: &str) -> Option<&'a Value> {
    b.as_object().and_then(|o| o.get(k))
}
/// Required @IsString field.
#[allow(dead_code)]
pub fn req_string(b: &Value, k: &str) -> Result<String, ApiError> {
    match field(b, k) {
        Some(Value::String(s)) => Ok(s.clone()),
        _ => Err(ApiError::bad(format!("{k} must be a string"))),
    }
}
/// @IsOptional @IsString: absent/null -> None (outer), else string.
/// Returns Some(None) for explicit null is collapsed: callers that
/// must distinguish use `field` directly.
#[allow(dead_code)]
pub fn opt_string(b: &Value, k: &str) -> Result<Option<String>, ApiError> {
    match field(b, k) {
        None | Some(Value::Null) => Ok(None),
        Some(Value::String(s)) => Ok(Some(s.clone())),
        _ => Err(ApiError::bad(format!("{k} must be a string"))),
    }
}
#[allow(dead_code)]
pub fn is_uuid(s: &str) -> bool {
    uuid::Uuid::parse_str(s).is_ok()
}
/// JS number formatting for error messages (300 not 300.0).
#[allow(dead_code)]
pub fn js_num(n: f64) -> String {
    if n == n.trunc() && n.abs() < 1e15 {
        format!("{}", n as i64)
    } else {
        let s = format!("{n}");
        s
    }
}

/// JS Number() for query page/perPage (controller). Empty string
/// is falsy in the controller -> undefined -> None here.
pub fn js_number(v: Option<&str>) -> Option<f64> {
    match v {
        None | Some("") => None,
        Some(s) => {
            let t = s.trim();
            if t.is_empty() {
                return Some(0.0);
            }
            // Number() accepts hex etc.; parse::<f64> covers the
            // decimal/exponent/Infinity shapes clients send.
            Some(t.parse::<f64>().unwrap_or(f64::NAN))
        }
    }
}

/// new Date(s).toISOString() wall time (UTC, no Z) for ::timestamp
/// binds, mirroring the Node repo. None = invalid Date (Node
/// RangeError -> 500). Date-only = UTC midnight (JS); naive
/// date-time treated as UTC (JS would use server TZ — gap).
pub fn js_date_wall(s: &str) -> Option<String> {
    let iso = if s.len() == 10 && s.as_bytes().get(4) == Some(&b'-') {
        format!("{s}T00:00:00Z")
    } else if s.ends_with('Z') || s.contains('+') || s.rfind('-').is_some_and(|i| i > 10) {
        s.to_string()
    } else {
        format!("{s}Z")
    };
    let dt = time::OffsetDateTime::parse(&iso, &time::format_description::well_known::Rfc3339)
        .ok()?
        .to_offset(time::UtcOffset::UTC);
    Some(format!(
        "{:04}-{:02}-{:02} {:02}:{:02}:{:02}.{:03}",
        dt.year(),
        dt.month() as u8,
        dt.day(),
        dt.hour(),
        dt.minute(),
        dt.second(),
        dt.millisecond()
    ))
}

pub fn escape_like(s: &str) -> String {
    s.replace('\\', "\\\\")
        .replace('%', "\\%")
        .replace('_', "\\_")
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]
mod tests {
    use super::*;
    #[test]
    fn dates_and_numbers() {
        assert_eq!(
            js_date_wall("2026-01-02").as_deref(),
            Some("2026-01-02 00:00:00.000")
        );
        assert_eq!(
            js_date_wall("2026-01-02T06:00:00+06:00").as_deref(),
            Some("2026-01-02 00:00:00.000")
        );
        assert_eq!(js_date_wall("junk"), None);
        assert_eq!(js_number(Some("")), None);
        assert!(js_number(Some("abc")).unwrap().is_nan());
        assert_eq!(escape_like("a%b_c"), "a\\%b\\_c");
    }
}
