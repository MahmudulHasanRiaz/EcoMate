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

/// SetScheduleDto + service validateDays. DTO: days @IsArray
/// @IsInt(each) @ArrayMaxSize(7), note @IsOptional @IsString.
/// Service (after employee 404): >7 / range / unique messages.
pub fn validate_days_dto(body: &Value) -> Result<Vec<i64>, ApiError> {
    let days = match field(body, "days") {
        Some(Value::Array(a)) => a,
        _ => return Err(ApiError::bad("days must be an array")),
    };
    if days.len() > 7 {
        return Err(ApiError::bad("days must contain no more than 7 elements"));
    }
    let mut out = Vec::new();
    for d in days {
        match d.as_i64() {
            Some(n) => out.push(n),
            None => {
                return Err(ApiError::bad(
                    "each value in days must be an integer number",
                ));
            }
        }
    }
    let _ = opt_string(body, "note")?;
    Ok(out)
}

/// Service validateDays (runs after employee existence in Node).
pub fn validate_days_service(days: &[i64]) -> Result<Vec<i64>, ApiError> {
    if days.len() > 7 {
        return Err(ApiError::bad("days must not exceed 7 entries"));
    }
    for d in days {
        if !(0..=6).contains(d) {
            return Err(ApiError::bad("days must be integers between 0 and 6"));
        }
    }
    let mut sorted = days.to_vec();
    sorted.sort_unstable();
    sorted.dedup();
    if sorted.len() != days.len() {
        return Err(ApiError::bad("days must be unique"));
    }
    Ok(sorted)
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]
mod tests {
    use super::*;
    use serde_json::json;
    #[test]
    fn days_validation() {
        assert_eq!(
            validate_days_dto(&json!({"days":[1,0]})).unwrap(),
            vec![1, 0]
        );
        assert!(validate_days_dto(&json!({"days":[1.5]})).is_err());
        assert!(validate_days_service(&[1, 1]).is_err());
        assert!(validate_days_service(&[7]).is_err());
        assert_eq!(validate_days_service(&[5, 0]).unwrap(), vec![0, 5]);
    }
}
