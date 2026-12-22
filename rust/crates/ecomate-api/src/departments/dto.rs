//! DTOs + error (Node departments dto/*.ts).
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
pub(crate) fn de_present<'de, D, T>(d: D) -> Result<Option<Option<T>>, D::Error>
where
    D: serde::Deserializer<'de>,
    T: Deserialize<'de>,
{
    Ok(Some(Option::<T>::deserialize(d)?))
}

/// CreateDepartmentDto; Update = PartialType (same fields optional).
#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DepartmentBody {
    #[serde(default, deserialize_with = "de_present")]
    pub name: Option<Option<String>>,
    #[serde(default, deserialize_with = "de_present")]
    pub description: Option<Option<String>>,
    #[serde(default, deserialize_with = "de_present")]
    pub is_active: Option<Option<bool>>,
}

/// Node service slugify: name.toLowerCase().replace(/\s+/g, '-').
pub fn slugify(name: &str) -> String {
    let lower = name.to_lowercase();
    let mut out = String::with_capacity(lower.len());
    let mut in_ws = false;
    for c in lower.chars() {
        if c.is_whitespace() {
            if !in_ws {
                out.push('-');
            }
            in_ws = true;
        } else {
            out.push(c);
            in_ws = false;
        }
    }
    out
}

/// class-validator: create name @IsString @IsNotEmpty; update
/// PartialType keeps validators for present non-null values.
pub fn validate(body: &DepartmentBody, create: bool) -> Result<(), ApiError> {
    match &body.name {
        Some(Some(n)) if n.is_empty() => Err(ApiError::bad("name should not be empty")),
        Some(None) if create => Err(ApiError::bad("name should not be empty")),
        None if create => Err(ApiError::bad("name should not be empty")),
        _ => Ok(()),
    }
}

/// JS parseInt for query params: leading signed integer, else None
/// (NaN). Empty string is falsy in the Node controller -> default.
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

/// Node findAll: perPage = min(100, max(1, floor(perPage) || 20)).
pub fn clamp_per_page(raw: Option<i64>) -> i64 {
    match raw {
        None | Some(0) => 20,
        Some(v) => v.clamp(1, 100),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn slugify_matches_node() {
        assert_eq!(slugify("Human Resources"), "human-resources");
        assert_eq!(slugify("Sales  &  Marketing"), "sales-&-marketing");
        assert_eq!(slugify("IT"), "it");
    }
    #[test]
    fn validate_create_requires_name() {
        let empty = DepartmentBody::default();
        assert!(validate(&empty, true).is_err());
        assert!(validate(&empty, false).is_ok());
        let null_name = DepartmentBody {
            name: Some(None),
            ..Default::default()
        };
        assert!(validate(&null_name, true).is_err());
        // Update with explicit null passes validation (Node IsOptional);
        // the NULL bind then fails at the DB, as in Node.
        assert!(validate(&null_name, false).is_ok());
    }
    #[test]
    fn pagination_parse_and_clamp() {
        assert_eq!(parse_int_js(None, 1), Some(1));
        assert_eq!(parse_int_js(Some(""), 20), Some(20));
        assert_eq!(parse_int_js(Some("12abc"), 1), Some(12));
        assert_eq!(parse_int_js(Some("abc"), 1), None);
        assert_eq!(clamp_per_page(None), 20);
        assert_eq!(clamp_per_page(Some(0)), 20);
        assert_eq!(clamp_per_page(Some(500)), 100);
        assert_eq!(clamp_per_page(Some(-3)), 1);
    }
}
