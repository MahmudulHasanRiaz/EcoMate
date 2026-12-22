//! Attendance-device DTOs (Node attendance-devices/dto/*.ts) + error.
//! Credentials are write-only: never selected/returned, only
//! `hasCredentials` presence (credential-presence repo).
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
#[serde(rename_all = "camelCase")]
pub struct CreateMapping {
    pub employee_id: Option<String>,
    pub device_employee_id: Option<String>,
}
#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EventsQuery {
    pub status: Option<String>,
    pub page: Option<String>,
    pub per_page: Option<String>,
}
#[derive(Debug, Default, Deserialize)]
pub struct SettingsBody {
    pub mode: Option<String>,
}
pub const EVENT_TYPES: &[&str] = &["CHECK_IN", "CHECK_OUT", "BREAK_START", "BREAK_END", "PUNCH"];
pub const CSV_HEADER: &str = "deviceEmployeeId,eventType,occurredAt";
