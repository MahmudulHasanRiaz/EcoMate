//! Guard errors with Node-exact status/code/message (main `69d487c`).
//!
//! Coded 403s come from `common/errors/forbidden.ts`:
//! `ForbiddenException({statusCode:403, code, message})`; the global
//! filter appends `timestamp` + `path`. FeatureGuard adds `feature`.
//! Plain Nest exceptions (401/503 string) render
//! `{statusCode, message, error, timestamp, path}`.

use axum::Json;
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use serde_json::{Map, Value};

/// One guard denial, rendered exactly as Node renders it.
#[derive(Debug, Clone)]
pub struct GuardError {
    /// HTTP status.
    pub status: u16,
    /// Machine code for coded bodies (`forbidden()` / upstream 503).
    pub code: Option<&'static str>,
    /// Exact Node message.
    pub message: String,
    /// FeatureGuard's extra `feature` field.
    pub feature: Option<String>,
}

impl GuardError {
    pub(crate) fn coded(code: &'static str, message: impl Into<String>) -> Self {
        Self {
            status: 403,
            code: Some(code),
            message: message.into(),
            feature: None,
        }
    }
    pub(crate) fn plain(status: u16, message: impl Into<String>) -> Self {
        Self {
            status,
            code: None,
            message: message.into(),
            feature: None,
        }
    }
    /// 401 `Authentication required` (no session, protected route).
    pub fn authentication_required() -> Self {
        Self::plain(401, "Authentication required")
    }
    /// 401 `Failed to create user profile`.
    pub fn profile_create_failed() -> Self {
        Self::plain(401, "Failed to create user profile")
    }
    /// 401 `Account is not active`.
    pub fn account_not_active() -> Self {
        Self::plain(401, "Account is not active")
    }
    /// 401 `Unknown organization role for this tenant`.
    pub fn unknown_org_role() -> Self {
        Self::plain(401, "Unknown organization role for this tenant")
    }
    /// 401 `Failed to load permissions` (loader error, fail closed).
    pub fn permissions_load_failed() -> Self {
        Self::plain(401, "Failed to load permissions")
    }
    /// 403 ORG_NOT_MEMBER (revoked staff / staff of another tenant).
    pub fn org_not_member() -> Self {
        Self::coded(
            "ORG_NOT_MEMBER",
            "You are not a member of this organization",
        )
    }
    /// 403 AUTHORIZATION_MISSING, no declaration on the route.
    pub fn authorization_missing() -> Self {
        Self::coded(
            "AUTHORIZATION_MISSING",
            "This route has no @Roles(), @Permissions(), or @OwnScoped() declaration",
        )
    }
    /// 403 AUTHORIZATION_MISSING, own-scoped but anonymous.
    pub fn authorization_missing_user() -> Self {
        Self::coded(
            "AUTHORIZATION_MISSING",
            "This route requires an authenticated user",
        )
    }
    /// 403 MFA_SETUP_REQUIRED (required-not-enrolled, grace over).
    pub fn mfa_setup_required() -> Self {
        Self::coded(
            "MFA_SETUP_REQUIRED",
            "Two-factor authentication setup is required for your role. Please enable it to continue.",
        )
    }
    /// 403 ROLE_DENIED.
    pub fn role_denied() -> Self {
        Self::coded("ROLE_DENIED", "Your role cannot access this area")
    }
    /// 403 PERMISSION_DENIED.
    pub fn permission_denied() -> Self {
        Self::coded("PERMISSION_DENIED", "Insufficient permissions")
    }
    /// 403 FEATURE_NOT_INCLUDED with `feature` field (FeatureGuard).
    pub fn feature_not_included(feature: &str) -> Self {
        Self {
            status: 403,
            code: Some("FEATURE_NOT_INCLUDED"),
            message: format!("Feature \"{feature}\" is not included in your plan"),
            feature: Some(feature.to_string()),
        }
    }
    /// 503 coded upstream body (429/5xx from auth service).
    pub fn auth_upstream_unavailable() -> Self {
        Self {
            status: 503,
            code: Some("AUTH_UPSTREAM_UNAVAILABLE"),
            message: "Central auth service unavailable".to_string(),
            feature: None,
        }
    }
    /// 503 plain transport body: `Central auth service unavailable: …`.
    pub fn auth_unavailable_detail(detail: &str) -> Self {
        Self::plain(503, format!("Central auth service unavailable: {detail}"))
    }
    /// 500 unhandled (Node global filter hides internals).
    pub fn internal() -> Self {
        Self::plain(500, "Internal server error")
    }
    /// 503 plain body with exact Node message (internal membership).
    pub fn unavailable_message(message: impl Into<String>) -> Self {
        Self::plain(503, message)
    }

    /// Node body for this error at `path` (query stripped, as Node).
    pub fn body(&self, path: &str, timestamp_iso: &str) -> Value {
        let mut map = Map::new();
        map.insert("statusCode".into(), Value::from(self.status));
        if let Some(code) = self.code {
            map.insert("code".into(), Value::String(code.to_string()));
        }
        if let Some(feature) = &self.feature {
            map.insert("feature".into(), Value::String(feature.clone()));
        }
        map.insert("message".into(), Value::String(self.message.clone()));
        if self.code.is_none() && self.status != 500 {
            let label = match self.status {
                401 => "Unauthorized",
                403 => "Forbidden",
                503 => "Service Unavailable",
                _ => "Error",
            };
            map.insert("error".into(), Value::String(label.to_string()));
        }
        map.insert("timestamp".into(), Value::String(timestamp_iso.to_string()));
        map.insert(
            "path".into(),
            Value::String(path.split('?').next().unwrap_or(path).to_string()),
        );
        Value::Object(map)
    }

    /// Render as an axum response for request `path`.
    pub fn into_response_with_path(self, path: &str) -> Response {
        let status = StatusCode::from_u16(self.status).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR);
        let ts = time::OffsetDateTime::now_utc()
            .format(&time::format_description::well_known::Rfc3339)
            .unwrap_or_else(|_| "1970-01-01T00:00:00Z".to_string());
        (status, Json(self.body(path, &ts))).into_response()
    }
}
