//! Console-inbox operator proxy (Node console-inbox controller
//! and service, main 69d487c): role gate, ensure system tenant
//! (platform DB), forward verbatim to tenant backend
//! `/internal/console-inbox/*` scoped by `x-system-tenant-id`,
//! status/body passthrough. Provider/Meta work happens in the
//! tenant backend — this surface never fakes it. Public
//! live-chat forwards to `/internal/console-inbox/public/*`
//! with NO operator headers, per-IP rate-limited first (Node
//! PUBLIC_LIMITS; in-process limiter — Redis seam absent in
//! PlatformState, named gap, same fallback posture as Node).

use std::time::Duration;

use axum::body::Bytes;
use axum::extract::{ConnectInfo, Extension, Path, RawQuery, State};
use axum::http::HeaderMap;
use axum::http::{StatusCode, header};
use axum::response::{IntoResponse, Response};
use ecomate_core::error::HttpError;
use serde_json::json;

use super::dto::{CHANNEL_ADMIN_ROLES, INBOX_WRITE_ROLES, SYSTEM_TENANT_SLUG};
use super::{dto, repo};
use crate::error::ApiError;
use crate::operator::{OperatorContext, READ_ROLES, require_roles};
use crate::proxy;
use crate::state::PlatformState;

const FORWARD_TIMEOUT: Duration = Duration::from_secs(15);

/// Shared forward core (Node ConsoleInboxService.forward):
/// secret check, ensure system tenant, proxy verbatim.
async fn forward(
    state: &PlatformState,
    method: &str,
    path: &str,
    raw_query: Option<String>,
    body: Option<Bytes>,
    extra_headers: Vec<(&str, String)>,
) -> Result<Response, ApiError> {
    // Node order: secret check before ensure.
    let Some(secret) = proxy::internal_secret() else {
        // Env-var name stays in server logs, never in the body.
        tracing::error!("console inbox unavailable: INTERNAL_SERVICE_SECRET not configured");
        return Err(ApiError(HttpError::new(
            503,
            "Console inbox is unavailable right now. Please try again later.",
        )));
    };
    let owner_email = dto::system_tenant_owner_email();
    let tenant_id = state
        .system_write("console-inbox.write", |conn| {
            Box::pin(async move { repo::ensure_system_tenant(conn, &owner_email).await })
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
    ];
    headers.extend(extra_headers);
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
            // Transport detail (upstream URL/host) is log-only.
            tracing::warn!(method, path = %path, error = %e, "console inbox forward failed");
            ApiError(HttpError::new(
                502,
                "Console inbox is unavailable right now. Please try again later.",
            ))
        })?;
    let status = StatusCode::from_u16(resp.status).unwrap_or(StatusCode::BAD_GATEWAY);
    if resp.status >= 500 {
        // Upstream 5xx bodies carry internal paths/SQL/seams —
        // never pass them through to the console. Status stays
        // honest (502 = our backend leg failed), body is generic.
        tracing::error!(
            method,
            path = %path,
            upstream_status = resp.status,
            upstream_body = %String::from_utf8_lossy(&resp.body[..resp.body.len().min(500)]),
            "console inbox upstream 5xx"
        );
        return Err(ApiError(HttpError::new(
            502,
            "Console inbox is unavailable right now. Please try again later.",
        )));
    }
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
    // Operator identity row for x-operator-name/email (Node
    // PlatformRequestUser carries them; Rust ctx has id+role).
    // Secret-missing 503 keeps Node order via forward() below;
    // identity read is best-effort only when a secret exists.
    // Identity is enrichment for x-operator-* headers only: a
    // failed lookup must never 500 the whole inbox (same posture
    // as /users activity enrichment).
    let identity = if proxy::internal_secret().is_some() {
        let operator_id = op.id.clone();
        match state
            .system_write("console-inbox.write", |conn| {
                Box::pin(async move { repo::operator_identity(conn, &operator_id).await })
            })
            .await
        {
            Ok(identity) => identity,
            Err(e) => {
                tracing::warn!(error = ?e, "console inbox operator identity lookup failed");
                None
            }
        }
    } else {
        None
    };
    let mut headers: Vec<(&str, String)> = vec![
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
    forward(&state, method, &path, raw_query, body, headers).await
}

/// Public live-chat forward (Node forwardPublic): per-IP rate
/// limit FIRST, then forward with NO operator identity — the
/// visitor session rides in body/query, never a platform
/// credential.
#[allow(clippy::too_many_arguments)]
async fn forward_public(
    state: PlatformState,
    headers: &HeaderMap,
    peer: Option<Extension<ConnectInfo<std::net::SocketAddr>>>,
    action: &str,
    method: &str,
    path: String,
    raw_query: Option<String>,
    body: Option<Bytes>,
) -> Result<Response, ApiError> {
    let ip = dto::client_ip(
        peer.map(|Extension(ConnectInfo(addr))| addr.ip()),
        headers.get("x-forwarded-for").and_then(|v| v.to_str().ok()),
    );
    let (limit, window_ms) = dto::public_limit(action);
    dto::rate_assert(
        &format!("live-chat:{action}:ip:{ip}"),
        limit,
        window_ms,
        dto::PUBLIC_RATE_MESSAGE,
    )?;
    forward(&state, method, &path, raw_query, body, Vec::new()).await
}

pub async fn public_status(
    State(state): State<PlatformState>,
    headers: HeaderMap,
    peer: Option<Extension<ConnectInfo<std::net::SocketAddr>>>,
    RawQuery(query): RawQuery,
) -> Result<Response, ApiError> {
    forward_public(
        state,
        &headers,
        peer,
        "status",
        "GET",
        "public/status".into(),
        query,
        None,
    )
    .await
}

pub async fn public_start(
    State(state): State<PlatformState>,
    headers: HeaderMap,
    peer: Option<Extension<ConnectInfo<std::net::SocketAddr>>>,
    body: Bytes,
) -> Result<Response, ApiError> {
    forward_public(
        state,
        &headers,
        peer,
        "start",
        "POST",
        "public/conversations".into(),
        None,
        Some(body),
    )
    .await
}

pub async fn public_profile(
    State(state): State<PlatformState>,
    headers: HeaderMap,
    peer: Option<Extension<ConnectInfo<std::net::SocketAddr>>>,
    Path(id): Path<String>,
    body: Bytes,
) -> Result<Response, ApiError> {
    forward_public(
        state,
        &headers,
        peer,
        "profile",
        "POST",
        format!(
            "public/conversations/{}/profile",
            proxy::encode_component(&id)
        ),
        None,
        Some(body),
    )
    .await
}

pub async fn public_messages(
    State(state): State<PlatformState>,
    headers: HeaderMap,
    peer: Option<Extension<ConnectInfo<std::net::SocketAddr>>>,
    Path(id): Path<String>,
    RawQuery(query): RawQuery,
) -> Result<Response, ApiError> {
    forward_public(
        state,
        &headers,
        peer,
        "readMessages",
        "GET",
        format!(
            "public/conversations/{}/messages",
            proxy::encode_component(&id)
        ),
        query,
        None,
    )
    .await
}

pub async fn public_post_message(
    State(state): State<PlatformState>,
    headers: HeaderMap,
    peer: Option<Extension<ConnectInfo<std::net::SocketAddr>>>,
    Path(id): Path<String>,
    body: Bytes,
) -> Result<Response, ApiError> {
    forward_public(
        state,
        &headers,
        peer,
        "postMessage",
        "POST",
        format!(
            "public/conversations/{}/messages",
            proxy::encode_component(&id)
        ),
        None,
        Some(body),
    )
    .await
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
