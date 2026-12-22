//! Plan-change + quote handlers (wave 8 lane C). Ported:
//! quotes list/console/tenant/get/send/decline, console request
//! list + reject, internal list/get/trial-review. Honest 501
//! (money legs): quote create/accept, request create/apply/
//! approve-payment.

use axum::Json;
use axum::extract::{Extension, Path, Query, State};
use axum::http::HeaderMap;
use ecomate_core::error::HttpError;
use serde::Deserialize;
use serde_json::Value;

use super::repo;
use crate::error::{ApiError, HandlerResult};
use crate::operator::{OperatorContext, WRITE_ROLES, require_read, require_roles};
use crate::state::{PlatformState, token_matches};

/// Status query param.
#[derive(Debug, Default, Deserialize)]
pub struct StatusQuery {
    /// Status filter.
    pub status: Option<String>,
}

fn bad(message: impl Into<String>) -> ApiError {
    ApiError(HttpError::bad_request(message))
}

fn check_internal(state: &PlatformState, headers: &HeaderMap) -> Result<(), ApiError> {
    let provided = headers
        .get("x-platform-service-token")
        .and_then(|v| v.to_str().ok());
    if token_matches(provided, &state.internal_token) {
        Ok(())
    } else {
        Err(ApiError(HttpError::unauthorized("Unauthorized")))
    }
}

/// GET /api/billing/quotes
pub async fn list_quotes(
    State(state): State<PlatformState>,
    ctx: Option<Extension<OperatorContext>>,
    Query(q): Query<StatusQuery>,
) -> HandlerResult {
    let op = require_read(&ctx)?;
    if let Some(s) = q.status.as_deref()
        && !["DRAFT", "SENT", "ACCEPTED", "DECLINED", "EXPIRED"].contains(&s)
    {
        return Err(bad(format!("Unknown quote status \"{s}\"")));
    }
    let status = q.status.clone();
    let out = state
        .read(&op, "billing.quotes", |conn| {
            Box::pin(async move { repo::list_quotes_for_console(conn, status.as_deref()).await })
        })
        .await?;
    Ok(Json(Value::Array(out)))
}

/// GET /api/billing/quotes/tenant/{tenantId}
pub async fn list_quotes_for_tenant(
    State(state): State<PlatformState>,
    ctx: Option<Extension<OperatorContext>>,
    Path(tenant_id): Path<String>,
) -> HandlerResult {
    let op = require_read(&ctx)?;
    let out = state
        .read(&op, "billing.quotes.tenant", |conn| {
            Box::pin(async move { repo::list_quotes_for_tenant(conn, &tenant_id).await })
        })
        .await?;
    Ok(Json(Value::Array(out)))
}

/// GET /api/billing/quotes/{id}
pub async fn get_quote(
    State(state): State<PlatformState>,
    ctx: Option<Extension<OperatorContext>>,
    Path(id): Path<String>,
) -> HandlerResult {
    let op = require_read(&ctx)?;
    let out = state
        .read(&op, "billing.quote", |conn| {
            Box::pin(async move { repo::get_quote(conn, &id).await })
        })
        .await?;
    match out {
        Some(v) => Ok(Json(v)),
        None => Err(ApiError::not_found("Quote")),
    }
}

/// POST /api/billing/quotes/{id}/send
pub async fn send_quote(
    State(state): State<PlatformState>,
    ctx: Option<Extension<OperatorContext>>,
    Path(id): Path<String>,
) -> HandlerResult {
    let op = require_roles(&ctx, &WRITE_ROLES)?;
    let out = state
        .write(&op, "billing.quote.sent", |conn| {
            Box::pin(async move { repo::send_quote(conn, &id).await })
        })
        .await?;
    Ok(Json(out))
}

/// POST /api/billing/quotes/{id}/decline
pub async fn decline_quote(
    State(state): State<PlatformState>,
    ctx: Option<Extension<OperatorContext>>,
    Path(id): Path<String>,
    Json(body): Json<Value>,
) -> HandlerResult {
    let op = require_roles(&ctx, &WRITE_ROLES)?;
    let reason = body
        .get("reason")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_string();
    if reason.trim().is_empty() {
        return Err(bad("A decline reason is required"));
    }
    let out = state
        .write(&op, "billing.quote.declined", |conn| {
            Box::pin(async move { repo::decline_quote(conn, &id, &reason).await })
        })
        .await?;
    Ok(Json(out))
}

/// GET /api/plan-change-requests (console)
pub async fn list_requests(
    State(state): State<PlatformState>,
    ctx: Option<Extension<OperatorContext>>,
    Query(q): Query<StatusQuery>,
) -> HandlerResult {
    let op = require_read(&ctx)?;
    if let Some(s) = q.status.as_deref()
        && !["PENDING", "APPLIED", "REJECTED"].contains(&s)
    {
        return Err(bad("Unknown plan change request status"));
    }
    let status = q.status.clone();
    let out = state
        .read(&op, "plan-change-requests", |conn| {
            Box::pin(async move { repo::list_requests_for_console(conn, status.as_deref()).await })
        })
        .await?;
    Ok(Json(Value::Array(out)))
}

/// POST /api/plan-change-requests/{id}/reject
pub async fn reject_request(
    State(state): State<PlatformState>,
    ctx: Option<Extension<OperatorContext>>,
    Path(id): Path<String>,
    Json(body): Json<Value>,
) -> HandlerResult {
    let op = require_roles(&ctx, &WRITE_ROLES)?;
    let reason = body
        .get("reason")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .trim()
        .to_string();
    if reason.is_empty() {
        return Err(bad("A rejection reason is required"));
    }
    let actor_id = op.id.clone();
    let out = state
        .write(&op, "plan-change-request.rejected", |conn| {
            Box::pin(async move { repo::reject_request(conn, &id, &reason, Some(&actor_id)).await })
        })
        .await?;
    Ok(Json(out))
}

/// GET /api/internal/tenants/{tenantId}/plan-change-requests
pub async fn internal_list(
    State(state): State<PlatformState>,
    headers: HeaderMap,
    Path(tenant_id): Path<String>,
) -> HandlerResult {
    check_internal(&state, &headers)?;
    let out = state
        .system_read("plan-change-requests.internal", |conn| {
            Box::pin(async move { repo::list_requests_for_tenant(conn, &tenant_id).await })
        })
        .await?;
    Ok(Json(Value::Array(out)))
}

/// GET /api/internal/tenants/{tenantId}/plan-change-requests/{id}
pub async fn internal_get(
    State(state): State<PlatformState>,
    headers: HeaderMap,
    Path((tenant_id, id)): Path<(String, String)>,
) -> HandlerResult {
    check_internal(&state, &headers)?;
    let out = state
        .system_read("plan-change-requests.internal", |conn| {
            Box::pin(async move { repo::request_for_tenant(conn, &tenant_id, &id).await })
        })
        .await?;
    match out {
        Some(v) => Ok(Json(v)),
        None => Err(ApiError::not_found("Plan change request")),
    }
}

/// GET /api/internal/tenants/{tenantId}/trial-review
pub async fn internal_trial_review(
    State(state): State<PlatformState>,
    headers: HeaderMap,
    Path(tenant_id): Path<String>,
) -> HandlerResult {
    check_internal(&state, &headers)?;
    let out = state
        .system_read("plan-change-requests.trial-review", |conn| {
            Box::pin(async move { repo::trial_review(conn, &tenant_id).await })
        })
        .await?;
    match out {
        Some(v) => Ok(Json(v)),
        None => Err(ApiError::not_found("Tenant")),
    }
}

/// WRITE_ROLES gate, then 501.
pub async fn write_np(ctx: Option<Extension<OperatorContext>>) -> HandlerResult {
    require_roles(&ctx, &WRITE_ROLES)?;
    Err(ApiError::not_ported("This plan-change operation"))
}

/// Internal service-token gate (fail closed), then 501.
pub async fn internal_np(State(state): State<PlatformState>, headers: HeaderMap) -> HandlerResult {
    check_internal(&state, &headers)?;
    Err(ApiError::not_ported("This plan-change operation"))
}
