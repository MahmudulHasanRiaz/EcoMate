//! Thin tenant-subscription handlers
//! (Node tenant-subscription.controller.ts). All five routes
//! are platform-API proxy legs (see repo.rs); validation +
//! tenant resolution run first, exactly as Node.
use super::dto::*;
use super::repo::platform_leg;
use crate::tenant_middleware::TenantContext;
use axum::Json;
use axum::extract::{Extension, Path, State};
use ecomate_core::error::HttpError;
use ecomate_db::DbPool;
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

fn leg(method: &str, path: String) -> ApiError {
    ApiError::not_implemented(platform_leg(method, &path))
}

/// GET /api/subscription/plans — public catalogue, no tenant id.
pub async fn list_plans(State(_s): State<TenantSubscriptionState>) -> HandlerResult {
    Err(leg("GET", "/public/plans".into()))
}

/// GET /api/subscription/trial-review
pub async fn trial_review(
    State(_s): State<TenantSubscriptionState>,
    ctx: Option<Extension<TenantContext>>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    Err(leg("GET", format!("/internal/tenants/{t}/trial-review")))
}

/// GET /api/subscription/plan-change-requests
pub async fn list_requests(
    State(_s): State<TenantSubscriptionState>,
    ctx: Option<Extension<TenantContext>>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    Err(leg(
        "GET",
        format!("/internal/tenants/{t}/plan-change-requests"),
    ))
}

/// POST /api/subscription/plan-change-requests
pub async fn create_request(
    State(_s): State<TenantSubscriptionState>,
    ctx: Option<Extension<TenantContext>>,
    Json(body): Json<CreatePlanChangeRequestBody>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    validate_create(&body)?;
    Err(leg(
        "POST",
        format!("/internal/tenants/{t}/plan-change-requests"),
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
    Err(leg(
        "GET",
        format!("/internal/tenants/{t}/plan-change-requests/{id}"),
    ))
}
