//! Thin tenant-billing handlers (Node billing.controller.ts).
//! All six routes are platform-API proxy legs (see repo.rs);
//! validation + tenant resolution run first, exactly as Node.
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
pub struct BillingState {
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

/// GET /api/billing/methods — Node needs no tenant id here.
pub async fn methods(State(_s): State<BillingState>) -> HandlerResult {
    Err(leg("GET", "/internal/payment-methods".into()))
}

/// GET /api/billing/invoices
pub async fn invoices(
    State(_s): State<BillingState>,
    ctx: Option<Extension<TenantContext>>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    Err(leg("GET", format!("/internal/tenants/{t}/invoices")))
}

/// GET /api/billing/invoices/{id} (platform list filtered by id,
/// Node 404s 'Invoice not found' when absent — platform leg).
pub async fn invoice(
    State(_s): State<BillingState>,
    ctx: Option<Extension<TenantContext>>,
    Path(p1): Path<String>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    let id = parse_uuid(&p1)?;
    Err(leg(
        "GET",
        format!("/internal/tenants/{t}/invoices?invoiceId={id}&limit=1"),
    ))
}

/// POST /api/billing/invoices/{id}/coupon
pub async fn apply_coupon(
    State(_s): State<BillingState>,
    ctx: Option<Extension<TenantContext>>,
    Path(p1): Path<String>,
    Json(body): Json<ApplyCouponBody>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    let id = parse_uuid(&p1)?;
    let _code = validate_coupon(&body)?;
    Err(leg(
        "POST",
        format!("/internal/tenants/{t}/invoices/{id}/coupon"),
    ))
}

/// POST /api/billing/invoices/{id}/proofs
pub async fn submit_proof(
    State(_s): State<BillingState>,
    ctx: Option<Extension<TenantContext>>,
    Path(p1): Path<String>,
    Json(body): Json<SubmitProofBody>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    let _id = parse_uuid(&p1)?;
    validate_proof(&body)?;
    Err(leg("POST", format!("/internal/tenants/{t}/proofs")))
}

/// GET /api/billing/invoices/{id}/pdf (platform-rendered PDF stream).
pub async fn invoice_pdf(
    State(_s): State<BillingState>,
    ctx: Option<Extension<TenantContext>>,
    Path(p1): Path<String>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    let id = parse_uuid(&p1)?;
    Err(leg(
        "GET",
        format!("/internal/tenants/{t}/invoices/{id}/pdf"),
    ))
}
