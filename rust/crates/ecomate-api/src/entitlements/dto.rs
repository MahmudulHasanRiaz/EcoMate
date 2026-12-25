//! Entitlements DTOs (Node entitlements/dto/*, swu-ingest.dto.ts)
//! + error.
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
impl ApiError {
    pub fn bad(m: impl Into<String>) -> Self {
        Self(HttpError::bad_request(m))
    }
    pub fn unauthorized(m: impl Into<String>) -> Self {
        Self(HttpError::unauthorized(m))
    }
    pub fn not_found(m: impl Into<String>) -> Self {
        Self(HttpError::not_found(m))
    }
    pub fn conflict(m: impl Into<String>) -> Self {
        Self(HttpError::conflict(m))
    }
    pub fn not_implemented(m: impl Into<String>) -> Self {
        Self(HttpError::new(501, m))
    }
    pub fn bad_gateway(m: impl Into<String>) -> Self {
        Self(HttpError::new(502, m))
    }
    pub fn service_unavailable(m: impl Into<String>) -> Self {
        Self(HttpError::new(503, m))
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
#[serde(rename_all = "camelCase", default)]
pub struct InternalUsageQuery {
    pub tenant_id: Option<String>,
    pub slug: Option<String>,
    pub from: Option<String>,
    pub to: Option<String>,
}
#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct InternalMediaQuery {
    pub tenant_id: Option<String>,
    pub slug: Option<String>,
    pub q: Option<String>,
    #[serde(rename = "type")]
    pub media_type: Option<String>,
    pub category: Option<String>,
    pub folder: Option<String>,
    pub page: Option<String>,
    pub per_page: Option<String>,
    pub force: Option<String>,
}
#[derive(Debug, Default, Deserialize)]
#[serde(default)]
pub struct MediaMove {
    pub folder: Option<String>,
}
#[derive(Debug, Default, Deserialize)]
#[serde(default)]
pub struct MediaRename {
    pub filename: Option<String>,
}
#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct SwuIngest {
    pub tenant_id: Option<String>,
    pub date: Option<String>,
    pub counters: Option<Value>,
}
