//! Console-inbox operator proxy (Node console-inbox controller
//! and service, main 69d487c): role gate, ensure system tenant
//! (platform DB), forward verbatim to tenant backend
//! `/internal/console-inbox/*` scoped by `x-system-tenant-id`,
//! status/body passthrough. Provider/Meta work happens in the
//! tenant backend — this surface never fakes it. Public
//! live-chat: honest 501 (Redis per-IP rate-limit seam absent;
//! forwarding unrated would weaken Node's abuse bound).

use std::time::Duration;

use axum::body::Bytes;
use axum::extract::{Extension, Path, RawQuery, State};
use axum::http::{StatusCode, header};
use axum::response::{IntoResponse, Response};
use ecomate_core::error::HttpError;
use serde_json::json;

use super::dto::{CHANNEL_ADMIN_ROLES, INBOX_WRITE_ROLES, SYSTEM_TENANT_SLUG};
use super::{dto, repo};
use crate::error::{ApiError, HandlerResult};
use crate::operator::{OperatorContext, READ_ROLES, require_roles};
use crate::proxy;
use crate::state::PlatformState;

const FORWARD_TIMEOUT: Duration = Duration::from_secs(15);

/// Forward one operator request; upstream status/body verbatim.
async fn forward_operator(
    state: PlatformState,
    ctx: Option<Extension<OperatorContext>>,
    roles: &[&str],
    method: &str,
    path: String,
    raw_query: Option<String>,
    body: Option<Bytes>,
) -> Result<Response, ApiError> {
    let op = require_roles(&ctx, roles)?;
    // Node order: secret check before ensure.
    let Some(secret) = proxy::internal_secret() else {
        return Err(ApiError(HttpError::new(
            503,
            "INTERNAL_SERVICE_SECRET is not configured; console inbox is unavailable",
        )));
    };
    let owner_email = dto::system_tenant_owner_email();
    let operator_id = op.id.clone();
    let (tenant_id, identity) = state
        .system_write("console-inbox.write", |conn| {
            Box::pin(async move {
                let ensured = repo::ensure_system_tenant(conn, &owner_email).await?;
                let identity = repo::operator_identity(conn, &operator_id).await?;
                Ok::<_, ApiError>((ensured, identity))
            })
        })
        .await?;
    let tenant_id = match tenant_id {
        repo::Ensure::Ready(id) => id,
        repo::Ensure::Conflict => {
            return Err(ApiError(HttpError::conflict(format!(
                "Tenant slug \"{SYSTEM_TENANT_SLUG}\" is already used by a \
                 non-system tenant; console inbox is unavailable until \
                 this is resolved"
            ))));
        }
    };
    let query = raw_query
        .filter(|q| !q.is_empty())
        .map(|q| format!("?{q}"))
        .unwrap_or_default();
    let url = format!(
        "{}/internal/console-inbox/{}{}",
        proxy::api_base(),
        path.trim_start_matches('/'),
        query
    );
    let mut headers: Vec<(&str, String)> = vec![
        ("x-platform-service-token", secret),
        ("x-system-tenant-id", tenant_id),
        ("x-operator-id", op.id.clone()),
        ("x-operator-role", op.role.clone()),
    ];
    if let Some(identity) = &identity {
        if let Some(name) = identity["name"].as_str().filter(|n| !n.is_empty()) {
            // Backend decodeHeaderText expects encodeURIComponent.
            headers.push(("x-operator-name", proxy::encode_component(name)));
        }
        if let Some(email) = identity["email"].as_str().filter(|e| !e.is_empty()) {
            headers.push(("x-operator-email", email.to_string()));
        }
    }
    // Node: body forwarded for non-GET/DELETE, default {}.
    let payload = match method {
        "GET" | "DELETE" => None,
        _ => Some(match body {
            Some(bytes) if !bytes.is_empty() => bytes.to_vec(),
            _ => b"{}".to_vec(),
        }),
    };
    let resp = proxy::forward(method, &url, &headers, payload, FORWARD_TIMEOUT)
        .await
        .map_err(|e| {
            tracing::warn!(method, path = %path, "console inbox forward failed");
            ApiError(HttpError::new(
                502,
                format!("Console inbox backend unavailable: {e}"),
            ))
        })?;
    let status = StatusCode::from_u16(resp.status).unwrap_or(StatusCode::BAD_GATEWAY);
    if resp.body.is_empty() {
        return Ok((status, Bytes::new()).into_response());
    }
    // Node: JSON body passthrough; non-JSON wrapped {message}.
    if serde_json::from_slice::<serde_json::Value>(&resp.body).is_ok() {
        Ok((
            status,
            [(header::CONTENT_TYPE, "application/json")],
            Bytes::from(resp.body),
        )
            .into_response())
    } else {
        let text = String::from_utf8_lossy(&resp.body).to_string();
        Ok((status, axum::Json(json!({ "message": text }))).into_response())
    }
}

macro_rules! read_route {
    ($name:ident, $path:expr) => {
        pub async fn $name(
            State(state): State<PlatformState>,
            ctx: Option<Extension<OperatorContext>>,
            RawQuery(query): RawQuery,
        ) -> Result<Response, ApiError> {
            forward_operator(state, ctx, &READ_ROLES, "GET", $path.into(), query, None).await
        }
    };
}

macro_rules! write_route {
    ($name:ident, $roles:expr, $method:expr, $path:expr) => {
        pub async fn $name(
            State(state): State<PlatformState>,
            ctx: Option<Extension<OperatorContext>>,
            body: Bytes,
        ) -> Result<Response, ApiError> {
            forward_operator(state, ctx, $roles, $method, $path.into(), None, Some(body)).await
        }
    };
}

read_route!(overview, "overview");
read_route!(channels, "channels");
read_route!(conversations, "conversations");
read_route!(tags, "tags");
read_route!(saved_replies, "saved-replies");
read_route!(staff_candidates, "staff-candidates");

write_route!(
    enable_website,
    &CHANNEL_ADMIN_ROLES,
    "POST",
    "channels/website/enable"
);
write_route!(
    disable_website,
    &CHANNEL_ADMIN_ROLES,
    "POST",
    "channels/website/disable"
);
write_route!(
    start_conversation,
    &INBOX_WRITE_ROLES,
    "POST",
    "conversations/start"
);
write_route!(create_tag, &INBOX_WRITE_ROLES, "POST", "tags");
write_route!(
    create_saved_reply,
    &INBOX_WRITE_ROLES,
    "POST",
    "saved-replies"
);

pub async fn connect_intent(
    State(state): State<PlatformState>,
    ctx: Option<Extension<OperatorContext>>,
    Path(channel): Path<String>,
    body: Bytes,
) -> Result<Response, ApiError> {
    forward_operator(
        state,
        ctx,
        &CHANNEL_ADMIN_ROLES,
        "POST",
        format!(
            "channels/{}/connect-intent",
            proxy::encode_component(&channel)
        ),
        None,
        Some(body),
    )
    .await
}

pub async fn disconnect(
    State(state): State<PlatformState>,
    ctx: Option<Extension<OperatorContext>>,
    Path(id): Path<String>,
) -> Result<Response, ApiError> {
    forward_operator(
        state,
        ctx,
        &CHANNEL_ADMIN_ROLES,
        "DELETE",
        format!("channels/connections/{}", proxy::encode_component(&id)),
        None,
        None,
    )
    .await
}

pub async fn conversation(
    State(state): State<PlatformState>,
    ctx: Option<Extension<OperatorContext>>,
    Path(id): Path<String>,
    RawQuery(query): RawQuery,
) -> Result<Response, ApiError> {
    forward_operator(
        state,
        ctx,
        &READ_ROLES,
        "GET",
        format!("conversations/{}", proxy::encode_component(&id)),
        query,
        None,
    )
    .await
}

pub async fn update_conversation(
    State(state): State<PlatformState>,
    ctx: Option<Extension<OperatorContext>>,
    Path(id): Path<String>,
    body: Bytes,
) -> Result<Response, ApiError> {
    forward_operator(
        state,
        ctx,
        &INBOX_WRITE_ROLES,
        "PATCH",
        format!("conversations/{}", proxy::encode_component(&id)),
        None,
        Some(body),
    )
    .await
}

pub async fn messages(
    State(state): State<PlatformState>,
    ctx: Option<Extension<OperatorContext>>,
    Path(id): Path<String>,
    RawQuery(query): RawQuery,
) -> Result<Response, ApiError> {
    forward_operator(
        state,
        ctx,
        &READ_ROLES,
        "GET",
        format!("conversations/{}/messages", proxy::encode_component(&id)),
        query,
        None,
    )
    .await
}

pub async fn send_message(
    State(state): State<PlatformState>,
    ctx: Option<Extension<OperatorContext>>,
    Path(id): Path<String>,
    body: Bytes,
) -> Result<Response, ApiError> {
    forward_operator(
        state,
        ctx,
        &INBOX_WRITE_ROLES,
        "POST",
        format!("conversations/{}/messages", proxy::encode_component(&id)),
        None,
        Some(body),
    )
    .await
}

pub async fn update_tag(
    State(state): State<PlatformState>,
    ctx: Option<Extension<OperatorContext>>,
    Path(id): Path<String>,
    body: Bytes,
) -> Result<Response, ApiError> {
    forward_operator(
        state,
        ctx,
        &INBOX_WRITE_ROLES,
        "PATCH",
        format!("tags/{}", proxy::encode_component(&id)),
        None,
        Some(body),
    )
    .await
}

pub async fn delete_tag(
    State(state): State<PlatformState>,
    ctx: Option<Extension<OperatorContext>>,
    Path(id): Path<String>,
) -> Result<Response, ApiError> {
    forward_operator(
        state,
        ctx,
        &INBOX_WRITE_ROLES,
        "DELETE",
        format!("tags/{}", proxy::encode_component(&id)),
        None,
        None,
    )
    .await
}

pub async fn update_saved_reply(
    State(state): State<PlatformState>,
    ctx: Option<Extension<OperatorContext>>,
    Path(id): Path<String>,
    body: Bytes,
) -> Result<Response, ApiError> {
    forward_operator(
        state,
        ctx,
        &INBOX_WRITE_ROLES,
        "PATCH",
        format!("saved-replies/{}", proxy::encode_component(&id)),
        None,
        Some(body),
    )
    .await
}

pub async fn delete_saved_reply(
    State(state): State<PlatformState>,
    ctx: Option<Extension<OperatorContext>>,
    Path(id): Path<String>,
) -> Result<Response, ApiError> {
    forward_operator(
        state,
        ctx,
        &INBOX_WRITE_ROLES,
        "DELETE",
        format!("saved-replies/{}", proxy::encode_component(&id)),
        None,
        None,
    )
    .await
}

/// Public live-chat: honest 501 — Redis per-IP rate-limit seam
/// (Node PUBLIC_LIMITS) not ported; never forward
/// public traffic unrated.
pub async fn public_np() -> HandlerResult {
    Err(ApiError::not_ported(
        "Public live-chat (Redis per-IP rate-limit seam)",
    ))
}
