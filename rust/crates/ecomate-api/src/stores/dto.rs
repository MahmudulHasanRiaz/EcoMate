//! Store DTO shapes (Node stores/dto/stores.dto.ts + import.dto.ts).
//! Credentials are write-only, never returned by any read.

use axum::{
    Json,
    http::StatusCode,
    response::{IntoResponse, Response},
};
use ecomate_core::error::HttpError;
use ecomate_db::DbError;
use serde::Deserialize;
use serde_json::Value;

/// Handler error: Node `{...payload,timestamp,path}` contract.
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
    pub fn not_implemented(m: impl Into<String>) -> Self {
        Self(HttpError::new(501, m))
    }
    pub fn not_found(m: impl Into<String>) -> Self {
        Self(HttpError::not_found(m.into()))
    }
    pub fn conflict(m: impl Into<String>) -> Self {
        Self(HttpError::conflict(m))
    }
    pub fn forbidden(m: impl Into<String>) -> Self {
        Self(HttpError::forbidden(m.into()))
    }
    pub fn unauthorized(m: impl Into<String>) -> Self {
        Self(HttpError::unauthorized(m))
    }
    pub fn unavailable(m: impl Into<String>) -> Self {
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

/// POST /api/stores body (CreateStoreDto).
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
#[allow(dead_code)]
pub(crate) struct CreateStoreDto {
    pub kind: String,
    pub name: String,
    pub domain: Option<String>,
    pub provider_store_id: Option<String>,
    pub credentials: Option<Value>,
    #[serde(default)]
    pub callback_base_url: Option<String>,
}

/// PATCH /api/stores/{id} body (UpdateStoreDto, BR-09 no delete mode).
#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct UpdateStoreDto {
    pub name: Option<String>,
    pub settings: Option<Value>,
    pub auto_sync_enabled: Option<bool>,
    pub logo_url: Option<String>,
    pub sync_scope: Option<Value>,
    pub sync_direction: Option<Value>,
    pub initial_sync_policy: Option<String>,
}

/// POST credentials/reconnect body (RotateStoreCredentialsDto).
#[derive(Debug, Deserialize)]
pub(crate) struct RotateCredentialsDto {
    pub credentials: Value,
}

/// POST import-skips body (CreateImportSkipDto).
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct CreateImportSkipDto {
    pub remote_id: String,
    pub note: Option<String>,
}

/// Generic list query.
#[derive(Debug, Default, Deserialize)]
#[allow(dead_code)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ListQuery {
    pub page: Option<String>,
    pub per_page: Option<String>,
    pub search: Option<String>,
    pub state: Option<String>,
    pub sync_state: Option<String>,
    pub sort: Option<String>,
    pub store_id: Option<String>,
    pub status: Option<String>,
    pub scope: Option<String>,
}

/// PUT store-availability-rules/{categoryId} body.
#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct AvailabilityRuleDto {
    pub enabled: Option<bool>,
    pub store_ids: Option<Vec<String>>,
    pub mode: Option<String>,
}

/// PUT products/{id}/store-availability body.
#[derive(Debug, Default, Deserialize)]
#[allow(dead_code)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ProductAvailabilityDto {
    pub store_ids: Option<Vec<String>>,
    pub assignments: Option<Value>,
}
