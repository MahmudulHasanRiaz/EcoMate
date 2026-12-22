//! Plan-change write handlers (wave 28 lane 2): quote
//! create/accept, internal request create, apply and
//! approve-payment. WRITE_ROLES for console legs, service token
//! for the internal create; audit via PlatformState write /
//! system_write.

use axum::Json;
use axum::extract::{Extension, Path, State};
use axum::http::HeaderMap;
use serde_json::{Value, json};

use super::handlers::check_internal;
use super::repo_write;
use crate::error::HandlerResult;
use crate::operator::{OperatorContext, WRITE_ROLES, require_roles};
use crate::state::PlatformState;

fn body_or_empty(body: Option<Json<Value>>) -> Value {
    body.map(|Json(v)| v).unwrap_or_else(|| json!({}))
}

/// POST /api/billing/quotes/tenant/{tenantId}
pub async fn create_quote(
    State(state): State<PlatformState>,
    ctx: Option<Extension<OperatorContext>>,
    Path(tenant_id): Path<String>,
    Json(body): Json<Value>,
) -> HandlerResult {
    let op = require_roles(&ctx, &WRITE_ROLES)?;
    let actor_id = op.id.clone();
    let out = state
        .write(&op, "billing.quote.create", |conn| {
            Box::pin(
                async move { repo_write::create_quote(conn, &tenant_id, &actor_id, &body).await },
            )
        })
        .await?;
    Ok(Json(out))
}

/// POST /api/billing/quotes/{id}/accept
pub async fn accept_quote(
    State(state): State<PlatformState>,
    ctx: Option<Extension<OperatorContext>>,
    Path(id): Path<String>,
    body: Option<Json<Value>>,
) -> HandlerResult {
    let op = require_roles(&ctx, &WRITE_ROLES)?;
    let body = body_or_empty(body);
    let out = state
        .write(&op, "billing.quote.accepted", |conn| {
            Box::pin(async move { repo_write::accept_quote(conn, &id, &body).await })
        })
        .await?;
    Ok(Json(out))
}

/// POST /api/internal/tenants/{tenantId}/plan-change-requests
pub async fn internal_create(
    State(state): State<PlatformState>,
    headers: HeaderMap,
    Path(tenant_id): Path<String>,
    Json(body): Json<Value>,
) -> HandlerResult {
    check_internal(&state, &headers)?;
    let out = state
        .system_write("plan-change-requests.internal.create", |conn| {
            Box::pin(async move { repo_write::create_request(conn, &tenant_id, &body).await })
        })
        .await?;
    Ok(Json(out))
}

/// POST /api/plan-change-requests/{id}/apply
pub async fn apply_request(
    State(state): State<PlatformState>,
    ctx: Option<Extension<OperatorContext>>,
    Path(id): Path<String>,
    body: Option<Json<Value>>,
) -> HandlerResult {
    let op = require_roles(&ctx, &WRITE_ROLES)?;
    let actor_id = op.id.clone();
    let body = body_or_empty(body);
    let out = state
        .write(&op, "plan-change-request.applied", |conn| {
            Box::pin(async move { repo_write::apply_request(conn, &id, &actor_id, &body).await })
        })
        .await?;
    Ok(Json(out))
}

/// POST /api/plan-change-requests/{id}/approve-payment
pub async fn approve_payment(
    State(state): State<PlatformState>,
    ctx: Option<Extension<OperatorContext>>,
    Path(id): Path<String>,
    body: Option<Json<Value>>,
) -> HandlerResult {
    let op = require_roles(&ctx, &WRITE_ROLES)?;
    let actor_id = op.id.clone();
    let body = body_or_empty(body);
    let out = state
        .write(&op, "plan-change-request.payment-approved", |conn| {
            Box::pin(async move { repo_write::approve_payment(conn, &id, &actor_id, &body).await })
        })
        .await?;
    Ok(Json(out))
}
