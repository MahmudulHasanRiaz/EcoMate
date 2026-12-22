//! Packing DTOs (Node packing/dto/packing.dto.ts) + error.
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
    pub fn conflict(m: impl Into<String>) -> Self {
        Self(HttpError::conflict(m.into()))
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
pub struct QueueQuery {
    pub search: Option<String>,
}
#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ScanBody {
    pub code: Option<String>,
}
#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DoneBody {
    pub verification_mode: Option<String>,
}
#[derive(Debug, Default, Deserialize)]
pub struct HoldBody {
    pub reason: Option<String>,
    pub notes: Option<String>,
}
#[derive(Debug, Default, Deserialize)]
pub struct StatsQuery {
    pub all: Option<String>,
}
#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HistoryQuery {
    pub packer_id: Option<String>,
}
pub const HOLD_REASONS: &[&str] = &[
    "Product Missing",
    "Stock Issue",
    "Damaged Product",
    "Waiting for Approval",
    "Customer Request",
    "Other",
];
pub const VERIFICATION_MODES: &[&str] = &["strict_scan", "manual_allowed"];
