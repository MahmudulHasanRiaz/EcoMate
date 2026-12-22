//! Thin tenant-subscription handlers (Node
//! tenant-subscription.controller.ts/.service.ts platform proxy,
//! tenant_domains pattern). Entitlements WS publish after create
//! not ported (no publish seam yet — named gap).
use super::dto::*;
use super::repo;
use crate::guard::AuthUser;
use crate::tenant_middleware::TenantContext;
use axum::Json;
use axum::extract::{Extension, Path, State};
use ecomate_core::error::HttpError;
use ecomate_db::DbPool;
use serde_json::json;
use std::sync::Arc;
use uuid::Uuid;

#[derive(Clone)]
pub struct TenantSubscriptionState {
    pub db: Arc<DbPool>,
}

fn tenant(ctx: &Option<Extension<TenantContext>>) -> Result<Uuid, ApiError> {
    ctx.as_ref()
        .and_then(|Extension(c)| c.tenant_id.parse().ok())
        .ok_or_else(|| ApiError(HttpError::forbidden("Tenant context required")))
}

/// GET /api/subscription/plans — public catalogue, no tenant id.
pub async fn list_plans(State(_s): State<TenantSubscriptionState>) -> HandlerResult {
    Ok(Json(
        repo::platform_fetch("/public/plans", reqwest::Method::GET, None).await?,
    ))
}

/// GET /api/subscription/trial-review
pub async fn trial_review(
    State(_s): State<TenantSubscriptionState>,
    ctx: Option<Extension<TenantContext>>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    Ok(Json(
        repo::platform_fetch(
            &format!("/internal/tenants/{t}/trial-review"),
            reqwest::Method::GET,
            None,
        )
        .await?,
    ))
}

/// GET /api/subscription/plan-change-requests
pub async fn list_requests(
    State(_s): State<TenantSubscriptionState>,
    ctx: Option<Extension<TenantContext>>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    Ok(Json(
        repo::platform_fetch(
            &format!("/internal/tenants/{t}/plan-change-requests"),
            reqwest::Method::GET,
            None,
        )
        .await?,
    ))
}

/// POST /api/subscription/plan-change-requests — Node spreads dto
/// + requestedBy (null when no user); undefined dto fields dropped.
pub async fn create_request(
    State(_s): State<TenantSubscriptionState>,
    ctx: Option<Extension<TenantContext>>,
    user: Option<Extension<AuthUser>>,
    Json(body): Json<CreatePlanChangeRequestBody>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    validate_create(&body)?;
    let mut payload = json!({
        "targetPlanId": body.target_plan_id,
        "requestedBy": user.map(|Extension(u)| u.user_id),
    });
    if let Some(v) = &body.note {
        payload["note"] = json!(v);
    }
    if let Some(v) = &body.add_on_ids {
        payload["addOnIds"] = json!(v);
    }
    if let Some(v) = &body.coupon_code {
        payload["couponCode"] = json!(v);
    }
    Ok(Json(
        repo::platform_fetch(
            &format!("/internal/tenants/{t}/plan-change-requests"),
            reqwest::Method::POST,
            Some(payload),
        )
        .await?,
    ))
}

/// GET /api/subscription/plan-change-requests/{id}
pub async fn get_request(
    State(_s): State<TenantSubscriptionState>,
    ctx: Option<Extension<TenantContext>>,
    Path(p1): Path<String>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    let id = parse_uuid(&p1)?;
    Ok(Json(
        repo::platform_fetch(
            &format!("/internal/tenants/{t}/plan-change-requests/{id}"),
            reqwest::Method::GET,
            None,
        )
        .await?,
    ))
}
