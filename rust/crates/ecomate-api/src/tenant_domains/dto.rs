//! DTOs + error (Node dto/add-tenant-domain.dto.ts).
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

#[derive(Debug, Default, Deserialize)]
pub struct AddDomainBody {
    pub host: Option<String>,
    pub purpose: Option<String>,
    /// Phase 5: attach to one EcoMate Website (Owner/Admin).
    #[serde(rename = "websiteId")]
    pub website_id: Option<String>,
}

#[derive(Debug, Default, Deserialize)]
pub struct SetRedirectBody {
    pub enabled: Option<bool>,
}

/// Node @Matches(/^[a-z0-9](?:[a-z0-9.-]{1,251}[a-z0-9])$/).
pub fn valid_host(host: &str) -> bool {
    let len = host.len();
    if !(3..=253).contains(&len) {
        return false;
    }
    let bytes = host.as_bytes();
    let alnum = |b: u8| b.is_ascii_lowercase() || b.is_ascii_digit();
    alnum(bytes[0])
        && alnum(bytes[len - 1])
        && bytes[1..len - 1]
            .iter()
            .all(|b| alnum(*b) || *b == b'.' || *b == b'-')
}

pub fn validate_add(body: &AddDomainBody) -> Result<(String, Option<String>), ApiError> {
    let host = match &body.host {
        Some(h) if valid_host(h) => h.clone(),
        _ => {
            return Err(ApiError::bad("host must be a valid lower-case hostname"));
        }
    };
    if let Some(purpose) = &body.purpose
        && !matches!(purpose.as_str(), "MAIN" | "REDIRECT" | "STANDARD")
    {
        return Err(ApiError::bad(
            "purpose must be one of the following values: MAIN, REDIRECT, STANDARD",
        ));
    }
    Ok((host, body.purpose.clone()))
}

/// Node ParseUUIDPipe.
pub fn parse_uuid_param(id: &str) -> Result<String, ApiError> {
    uuid::Uuid::parse_str(id)
        .map(|_| id.to_string())
        .map_err(|_| ApiError::bad("Validation failed (uuid is expected)"))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn host_regex() {
        assert!(valid_host("shop.example.com"));
        assert!(valid_host("a.b"));
        assert!(valid_host("my-shop.example-bd.com"));
        assert!(!valid_host("ab"));
        assert!(!valid_host("Shop.example.com"));
        assert!(!valid_host("-shop.example.com"));
        assert!(!valid_host("shop.example.com-"));
        assert!(!valid_host("shop_example.com"));
        assert!(!valid_host(""));
        assert!(valid_host(&format!("{}.com", "a".repeat(249))));
        assert!(!valid_host(&format!("{}.com", "a".repeat(250))));
    }
    #[test]
    fn add_validation() {
        let b = AddDomainBody {
            host: Some("shop.example.com".into()),
            purpose: Some("MAIN".into()),
            website_id: None,
        };
        assert!(validate_add(&b).is_ok());
        let b = AddDomainBody {
            host: Some("shop.example.com".into()),
            purpose: Some("ALIAS".into()),
            website_id: None,
        };
        assert!(validate_add(&b).is_err());
        assert!(parse_uuid_param("not-a-uuid").is_err());
        assert!(parse_uuid_param("550e8400-e29b-41d4-a716-446655440000").is_ok());
    }
}
