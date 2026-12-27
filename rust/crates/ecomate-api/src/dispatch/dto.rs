//! Dispatch DTOs (Node dispatch/dto/*.ts) + error.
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
        Self(HttpError::conflict(m))
    }
    /// Honest conditional 501: named absent seam, no partial write.
    pub fn seam(what: &str) -> Self {
        Self(HttpError::new(
            501,
            format!("{what} seam is not wired in Rust (conditional 501; no partial write)"),
        ))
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
pub struct DispatchQuery {
    #[serde(alias = "order_id")]
    pub order_id: Option<String>,
    pub unmatched: Option<String>,
    pub courier: Option<String>,
    pub status: Option<String>,
    pub search: Option<String>,
    #[serde(alias = "start_date")]
    pub start_date: Option<String>,
    #[serde(alias = "end_date")]
    pub end_date: Option<String>,
    pub page: Option<String>,
    // FE sends per_page; Node sent perPage. Accept both — silently
    // ignoring per_page made the server page at 20 while UI asked 10.
    #[serde(alias = "per_page")]
    pub per_page: Option<String>,
}
#[derive(Debug, Default, Deserialize)]
pub struct ActionBody {
    pub action: Option<String>,
}
