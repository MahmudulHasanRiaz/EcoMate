//! BA error body shape: `{code, message}` (+ status). Messages copied
//! from Node evidence (server.ts / auth-options.ts / BA defaults);
//! unpinned catalogue entries are labeled in AUTH-COVERAGE.md.

use axum::Json;
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use serde_json::json;

/// Typed auth error rendered exactly as BA renders it.
#[derive(Debug)]
pub struct AuthError {
    /// HTTP status.
    pub status: StatusCode,
    /// BA error code.
    pub code: &'static str,
    /// Human message.
    pub message: String,
    /// `Retry-After` seconds when set (lockout / rate limit).
    pub retry_after: Option<i64>,
}

impl AuthError {
    fn new(status: StatusCode, code: &'static str, message: impl Into<String>) -> Self {
        Self {
            status,
            code,
            message: message.into(),
            retry_after: None,
        }
    }

    /// 401 invalid credentials (BA default shape/message).
    pub fn invalid_credentials() -> Self {
        Self::new(
            StatusCode::UNAUTHORIZED,
            "INVALID_EMAIL_OR_PASSWORD",
            "Invalid email or password",
        )
    }

    /// 429 account lockout (server.ts verbatim).
    pub fn account_locked(retry_after: i64) -> Self {
        let mut e = Self::new(
            StatusCode::TOO_MANY_REQUESTS,
            "ACCOUNT_LOCKED",
            "Account is temporarily locked due to too many failed login attempts. Please try again later.",
        );
        e.retry_after = Some(retry_after.max(1));
        e
    }

    /// 429 IP / rate limit (server.ts verbatim).
    pub fn too_many_requests() -> Self {
        Self::new(
            StatusCode::TOO_MANY_REQUESTS,
            "TOO_MANY_REQUESTS",
            "Too many requests. Please try again later.",
        )
    }

    /// 400 validation with a BA-style code.
    pub fn bad_request(code: &'static str, message: impl Into<String>) -> Self {
        Self::new(StatusCode::BAD_REQUEST, code, message)
    }

    /// 401 generic.
    pub fn unauthorized(code: &'static str, message: impl Into<String>) -> Self {
        Self::new(StatusCode::UNAUTHORIZED, code, message)
    }

    /// 403 generic.
    pub fn forbidden(code: &'static str, message: impl Into<String>) -> Self {
        Self::new(StatusCode::FORBIDDEN, code, message)
    }

    /// 404 generic.
    pub fn not_found(code: &'static str, message: impl Into<String>) -> Self {
        Self::new(StatusCode::NOT_FOUND, code, message)
    }

    /// 409 generic (e.g. SOCIAL_ACCOUNT_ALREADY_LINKED).
    pub fn conflict(code: &'static str, message: impl Into<String>) -> Self {
        Self::new(StatusCode::CONFLICT, code, message)
    }

    /// 417 generic (BA EXPECTATION_FAILED, e.g. LINKING_FAILED).
    pub fn expectation_failed(code: &'static str, message: impl Into<String>) -> Self {
        Self::new(StatusCode::EXPECTATION_FAILED, code, message)
    }

    /// 500 internal, logging the underlying error with context.
    /// Use instead of `map_err(|_| AuthError::internal())` so the
    /// root cause is never swallowed.
    pub fn internal_logged<E: std::fmt::Display>(context: &'static str, err: E) -> Self {
        tracing::error!(context, error = %err, "auth.internal_error");
        Self::internal()
    }

    /// 500 internal — never leaks detail.
    pub fn internal() -> Self {
        Self::new(
            StatusCode::INTERNAL_SERVER_ERROR,
            "INTERNAL_SERVER_ERROR",
            "Internal server error",
        )
    }
}

impl From<sqlx::Error> for AuthError {
    fn from(err: sqlx::Error) -> Self {
        tracing::error!(error = %err, "auth db error");
        Self::internal()
    }
}

impl From<crate::formats::FormatError> for AuthError {
    fn from(err: crate::formats::FormatError) -> Self {
        tracing::error!(error = %err, "auth format error");
        Self::internal()
    }
}

impl IntoResponse for AuthError {
    fn into_response(self) -> Response {
        let mut res = (
            self.status,
            Json(json!({ "code": self.code, "message": self.message })),
        )
            .into_response();
        if let Some(secs) = self.retry_after
            && let Ok(v) = secs.to_string().parse()
        {
            res.headers_mut().insert("retry-after", v);
        }
        res
    }
}

/// Handler result alias.
pub type AuthResult<T> = Result<T, AuthError>;
