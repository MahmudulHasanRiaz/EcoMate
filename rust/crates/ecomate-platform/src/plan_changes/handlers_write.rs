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
    let audit_tenant = tenant_id.clone();
    let out = state
        .write_audited(
            &op,
            "billing.quote.create",
            crate::audit::record::AuditEvent::tenant(audit_tenant, "Quote", tenant_id.clone()),
            |conn| {
                Box::pin(async move {
                    repo_write::create_quote(conn, &tenant_id, &actor_id, &body).await
                })
            },
        )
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
    let pre_id = id.clone();
    let pre = state
        .read(&op, "billing.quote.accept.prepare", |conn| {
            Box::pin(async move { repo_write::quote_pre_read(conn, &pre_id).await })
        })
        .await?;
    // Expired quotes skip preparation; the write tx marks EXPIRED.
    let prepared = if pre.expired {
        None
    } else {
        Some(
            crate::metered::prepare_change_plan(
                &state,
                &crate::metered::PrepareInput {
                    tenant_id: &pre.tenant_id,
                    plan_version_id: &pre.plan_version_id,
                    effective_at: "immediate",
                    coupon_present: body["couponCode"]
                        .as_str()
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                        .is_some(),
                },
            )
            .await?,
        )
    };
    let audit_tenant = pre.tenant_id.clone();
    let audit_id = id.clone();
    let out = state
        .write_audited(
            &op,
            "billing.quote.accepted",
            crate::audit::record::AuditEvent::tenant(audit_tenant, "Quote", audit_id),
            |conn| {
                Box::pin(async move {
                    repo_write::accept_quote(conn, &id, &body, prepared.as_ref()).await
                })
            },
        )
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
    let (pre_id, pre_body) = (id.clone(), body.clone());
    let pre = state
        .read(&op, "plan-change-request.apply.prepare", |conn| {
            Box::pin(async move { repo_write::request_pre_read(conn, &pre_id, &pre_body).await })
        })
        .await?;
    let prepared = crate::metered::prepare_change_plan(
        &state,
        &crate::metered::PrepareInput {
            tenant_id: &pre.tenant_id,
            plan_version_id: &pre.plan_version_id,
            effective_at: "immediate",
            coupon_present: pre.coupon_present,
        },
    )
    .await?;
    let audit_tenant = pre.tenant_id.clone();
    let audit_id = id.clone();
    let out = state
        .write_audited(
            &op,
            "plan-change-request.applied",
            crate::audit::record::AuditEvent::tenant(audit_tenant, "PlanChangeRequest", audit_id),
            |conn| {
                Box::pin(async move {
                    repo_write::apply_request(conn, &id, &actor_id, &body, &prepared).await
                })
            },
        )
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
    let pre_id = id.clone();
    let audit_tenant = state
        .read(
            &op,
            "plan-change-request.payment-approved.prepare",
            |conn| Box::pin(async move { repo_write::request_tenant_id(conn, &pre_id).await }),
        )
        .await?;
    let audit_id = id.clone();
    let out = state
        .write_audited(
            &op,
            "plan-change-request.payment-approved",
            crate::audit::record::AuditEvent::tenant(audit_tenant, "PlanChangeRequest", audit_id),
            |conn| {
                Box::pin(
                    async move { repo_write::approve_payment(conn, &id, &actor_id, &body).await },
                )
            },
        )
        .await?;
    Ok(Json(out))
}
