//! DTOs + error (Node shipment).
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

/// Node shipment-transitions.ts (single source of truth there).
pub const SHIPMENT_STATUSES: [&str; 4] = ["pending", "shipped", "delivered", "cancelled"];

pub fn allowed_transitions(status: Option<&str>) -> Vec<&'static str> {
    match status {
        Some("pending") => vec!["shipped", "cancelled"],
        Some("shipped") => vec!["delivered", "cancelled"],
        _ => Vec::new(),
    }
}

pub fn is_valid_transition(from: Option<&str>, to: &str) -> bool {
    match from {
        None | Some("") => SHIPMENT_STATUSES.contains(&to),
        Some(f) => allowed_transitions(Some(f)).contains(&to),
    }
}

/// Outer None = absent (Node undefined, stripped), Some(None) =
/// explicit null (binds NULL), Some(Some(v)) = value.
pub(crate) fn de_present<'de, D, T>(d: D) -> Result<Option<Option<T>>, D::Error>
where
    D: serde::Deserializer<'de>,
    T: Deserialize<'de>,
{
    Ok(Some(Option::<T>::deserialize(d)?))
}

/// CreateOrUpdateShipmentDto: all @IsOptional @IsString,
/// status also @IsIn(SHIPMENT_STATUSES) (null skips validators).
#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ShipmentBody {
    #[serde(default, deserialize_with = "de_present")]
    pub tracking_no: Option<Option<String>>,
    #[serde(default, deserialize_with = "de_present")]
    pub courier: Option<Option<String>>,
    #[serde(default, deserialize_with = "de_present")]
    pub status: Option<Option<String>>,
}

pub fn validate(body: &ShipmentBody) -> Result<(), ApiError> {
    if let Some(Some(s)) = &body.status
        && !SHIPMENT_STATUSES.contains(&s.as_str())
    {
        return Err(ApiError::bad(
            "status must be one of the following values: pending, shipped, delivered, cancelled",
        ));
    }
    Ok(())
}

/// JS parseInt: leading signed integer, else None (NaN).
pub fn parse_int_js(v: Option<&str>) -> Option<i64> {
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

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn transitions_match_node() {
        assert_eq!(
            allowed_transitions(Some("pending")),
            ["shipped", "cancelled"]
        );
        assert!(allowed_transitions(Some("delivered")).is_empty());
        assert!(allowed_transitions(Some("bogus")).is_empty());
        assert!(is_valid_transition(None, "pending"));
        assert!(!is_valid_transition(Some("delivered"), "shipped"));
        assert!(is_valid_transition(Some("shipped"), "delivered"));
    }
    #[test]
    fn parse_int_js_cases() {
        assert_eq!(parse_int_js(Some("12abc")), Some(12));
        assert_eq!(parse_int_js(Some("abc")), None);
        assert_eq!(parse_int_js(Some("-3")), Some(-3));
        assert_eq!(parse_int_js(None), None);
    }
}
