//! Task DTOs (Node tasks/dto/*.ts) + error.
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
pub struct ListQuery {
    pub page: Option<String>,
    pub per_page: Option<String>,
    pub search: Option<String>,
    pub status: Option<String>,
    pub label: Option<String>,
    pub priority: Option<String>,
    pub sort: Option<String>,
    pub order: Option<String>,
    pub assigned_employee_id: Option<String>,
}
#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CreateTask {
    pub title: Option<String>,
    pub status: Option<String>,
    pub label: Option<String>,
    pub priority: Option<String>,
    pub assignee: Option<String>,
    pub assigned_employee_id: Option<String>,
    pub estimated_minutes: Option<i64>,
    pub description: Option<String>,
    pub due_date: Option<String>,
}
pub type UpdateTask = CreateTask;
#[derive(Debug, Default, Deserialize)]
pub struct BulkIds {
    #[serde(default)]
    pub ids: Vec<String>,
    pub status: Option<String>,
    pub priority: Option<String>,
}
#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TimerBody {
    pub employee_id: Option<String>,
    pub source: Option<String>,
    pub notes: Option<String>,
    pub mark_done: Option<bool>,
    pub duration_minutes: Option<i64>,
    pub started_at: Option<String>,
}
#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PageQuery {
    pub page: Option<String>,
    pub per_page: Option<String>,
    pub status: Option<String>,
}
#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProductivityQuery {
    pub from: Option<String>,
    pub to: Option<String>,
    pub department_id: Option<String>,
    pub employee_id: Option<String>,
    pub page: Option<String>,
    pub per_page: Option<String>,
}
