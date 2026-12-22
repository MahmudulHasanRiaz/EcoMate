//! Tenant realtime HTTP surface (wave 5 lane B): POST
//! /api/realtime/ticket mints the 60s `/tenant` Socket.IO ticket
//! behind the staff session (Node `TenantRealtimeController`,
//! main `69d487c`). Roles superadmin/admin/employee and the rest
//! of the guard chain run in middleware (route-meta table);
//! topic access is gated by effective permissions at mint time
//! (`topicsForStaff`), exactly as Node.

use std::sync::Arc;

use axum::Json;
use axum::Router;
use axum::extract::Extension;
use axum::response::{IntoResponse, Response};
use axum::routing::post;
use ecomate_core::error::HttpError;
use serde_json::json;
use uuid::Uuid;

use crate::guard::AuthUser;
use crate::tenant_middleware::TenantContext;

/// Tenant realtime routes.
pub fn router() -> Router {
    Router::new().route("/api/realtime/ticket", post(ticket))
}

fn now_ms() -> i64 {
    time::OffsetDateTime::now_utc().unix_timestamp() * 1000
}

fn err_response(e: &HttpError, path: &str) -> Response {
    let ts = time::OffsetDateTime::now_utc()
        .format(&time::format_description::well_known::Rfc3339)
        .unwrap_or_default();
    let status = axum::http::StatusCode::from_u16(e.status)
        .unwrap_or(axum::http::StatusCode::INTERNAL_SERVER_ERROR);
    (status, Json(e.body(path, &ts))).into_response()
}

/// POST /api/realtime/ticket — {ticket, topics, namespace,
/// expiresInSeconds} (Node shape verbatim). Secret chain
/// OAUTH_STATE_SECRET -> APP_ENCRYPTION_KEY ->
/// LICENSE_ENCRYPTION_KEY; absent = fail closed (Node throws 500).
pub async fn ticket(
    Extension(ctx): Extension<Arc<TenantContext>>,
    user: Option<Extension<AuthUser>>,
) -> Response {
    let path = "/api/realtime/ticket";
    let Some(Extension(user)) = user else {
        return err_response(&HttpError::internal(), path);
    };
    let role = user.role.as_str();
    let topics = ecomate_realtime::topics_for_staff(Some(role), &user.permissions);
    let payload = json!({
        "kind": "tenant-socket", "tenantId": ctx.tenant_id,
        "userId": user.user_id, "role": role,
        "topics": topics,
        "nonce": Uuid::new_v4().to_string(),
        "exp": now_ms() + 60_000,
    });
    match ecomate_realtime::secret_from_env() {
        Some(secret) => {
            let ticket = ecomate_realtime::sign_payload(&secret, &payload);
            Json(json!({
                "ticket": ticket,
                "topics": topics,
                "namespace": "/tenant",
                "expiresInSeconds": 60,
            }))
            .into_response()
        }
        None => err_response(&HttpError::internal(), path),
    }
}
