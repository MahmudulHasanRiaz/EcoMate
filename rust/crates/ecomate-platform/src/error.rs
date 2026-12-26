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
        // Single structured error: one message + stable `code`
        // FE can gate on (inbox/users triple-display root was FE,
        // but the payload must never carry the text 2-3 times).
        let mut body = self.0.body(path, &ts);
        if let Some(obj) = body.as_object_mut() {
            let message = obj
                .get("message")
                .and_then(|m| m.as_str())
                .unwrap_or_default()
                .to_string();
            let code = message
                .split_once(": ")
                .map(|(head, _)| head)
                .filter(|head| {
                    head.len() >= 3
                        && head
                            .bytes()
                            .all(|b| b.is_ascii_uppercase() || b == b'_')
                })
                .map(str::to_string)
                .unwrap_or_else(|| match self.0.status {
                    400 => "BAD_REQUEST".into(),
                    401 => "UNAUTHORIZED".into(),
                    403 => "FORBIDDEN".into(),
                    404 => "NOT_FOUND".into(),
                    409 => "CONFLICT".into(),
                    501 => "NOT_IMPLEMENTED".into(),
                    502 => "UPSTREAM_UNAVAILABLE".into(),
                    503 => "SERVICE_UNAVAILABLE".into(),
                    _ => "INTERNAL_ERROR".into(),
                });
            obj.insert("code".into(), serde_json::json!(code));
        }
        (status, Json(body)).into_response()
    }
}

impl IntoResponse for ApiError {
    fn into_response(self) -> Response {
        self.into_response_with_path("/")
    }
}

/// Handler result alias.
pub type HandlerResult = Result<Json<serde_json::Value>, ApiError>;
