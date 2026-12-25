//! Tenant-migration DTOs (Node tenant-migration.controller.ts) + error.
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
    pub fn not_found(m: impl Into<String>) -> Self {
        Self(HttpError::not_found(m.into()))
    }
    pub fn not_implemented(msg: &str) -> Self {
        Self(HttpError::plain(501, msg.to_string()))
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
#[serde(rename_all = "camelCase")]
pub struct CreateMigration {
    pub direction: Option<String>,
    pub mode: Option<String>,
    pub transport: Option<String>,
    pub validity_hours: Option<i64>,
}
#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExtendLink {
    pub validity_hours: Option<i64>,
}
#[derive(Debug, Default, Deserialize)]
pub struct Claim {
    pub token: Option<String>,
}
#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UploadChunk {
    pub index: Option<i64>,
    pub total_bytes: Option<i64>,
    pub sha256: Option<String>,
    pub data_base64: Option<String>,
}
/// Node PassphraseDto (export/import).
#[derive(Debug, Default, Deserialize)]
pub struct PassphraseBody {
    pub passphrase: Option<String>,
    pub mode: Option<String>,
}
/// Node DeltaFetchDto.
#[derive(Debug, Default, Deserialize)]
pub struct DeltaFetchBody {
    pub since: Option<String>,
    pub passphrase: Option<String>,
}
/// Node DeltaApplyDto.
#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DeltaApplyBody {
    pub package_base64: Option<String>,
    pub passphrase: Option<String>,
}
