//! Platform API error: Node HTTP contract shape (global-exception
//! filter, identical in platform-api and backend).

use axum::Json;
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use ecomate_core::error::HttpError;
use ecomate_db::DbError;

/// Error wrapper rendering `{statusCode,message,error,timestamp,path}`.
#[derive(Debug)]
pub struct ApiError(pub HttpError);

impl From<DbError> for ApiError {
    fn from(e: DbError) -> Self {
        // Audit/context failures are operator-visible in logs only;
        // Node hides internals behind the unhandled body.
        tracing::error!(error = %e, "platform db error");
        Self(HttpError::internal())
    }
}

impl From<HttpError> for ApiError {
    fn from(e: HttpError) -> Self {
        Self(e)
    }
}

impl ApiError {
    /// 404 with Node message `"<entity> not found"`.
    pub fn not_found(entity: &str) -> Self {
        Self(HttpError::not_found(format!("{entity} not found")))
    }
    /// Honest 501 for registered-but-not-ported routes (never fake).
    pub fn not_ported(what: &str) -> Self {
        Self(HttpError::new(
            501,
            format!("{what} is not yet ported to Rust"),
        ))
    }
    /// Render with request path + UTC ISO-8601 timestamp.
    pub fn into_response_with_path(self, path: &str) -> Response {
        let status =
            StatusCode::from_u16(self.0.status).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR);
        let ts = time::OffsetDateTime::now_utc()
            .format(&time::format_description::well_known::Rfc3339)
            .unwrap_or_else(|_| "1970-01-01T00:00:00Z".to_string());
        (status, Json(self.0.body(path, &ts))).into_response()
    }
}

impl IntoResponse for ApiError {
    fn into_response(self) -> Response {
        self.into_response_with_path("/")
    }
}

/// Handler result alias.
pub type HandlerResult = Result<Json<serde_json::Value>, ApiError>;
