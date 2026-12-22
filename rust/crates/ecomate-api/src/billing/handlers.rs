//! Thin tenant-billing handlers (Node billing.controller.ts +
//! billing.service.ts platform proxy, tenant_domains pattern).
//! Entitlements WS publish after coupon/proof not ported (no
//! publish seam in this crate state yet — named gap).
use super::dto::*;
use super::repo;
use crate::tenant_middleware::TenantContext;
use axum::Json;
use axum::extract::{Extension, Path, State};
use axum::http::header;
use axum::response::{IntoResponse, Response};
use ecomate_core::error::HttpError;
use ecomate_db::DbPool;
use serde_json::{Value, json};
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

/// GET /api/billing/methods — Node needs no tenant id here.
pub async fn methods(State(_s): State<BillingState>) -> HandlerResult {
    Ok(Json(
        repo::platform_fetch("/internal/payment-methods", reqwest::Method::GET, None).await?,
    ))
}

/// GET /api/billing/invoices
pub async fn invoices(
    State(_s): State<BillingState>,
    ctx: Option<Extension<TenantContext>>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    Ok(Json(
        repo::platform_fetch(
            &format!("/internal/tenants/{t}/invoices"),
            reqwest::Method::GET,
            None,
        )
        .await?,
    ))
}

/// GET /api/billing/invoices/{id} — platform list filtered by id,
/// Node 404s 'Invoice not found' when absent.
pub async fn invoice(
    State(_s): State<BillingState>,
    ctx: Option<Extension<TenantContext>>,
    Path(p1): Path<String>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    let id = parse_uuid(&p1)?;
    let list = repo::platform_fetch(
        &format!("/internal/tenants/{t}/invoices?invoiceId={id}&limit=1"),
        reqwest::Method::GET,
        None,
    )
    .await?;
    let found = list
        .as_array()
        .and_then(|rows| {
            rows.iter()
                .find(|row| row.get("id").and_then(Value::as_str) == Some(&id.to_string()))
        })
        .cloned();
    found
        .map(Json)
        .ok_or_else(|| ApiError::not_found("Invoice not found"))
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
    let code = validate_coupon(&body)?;
    Ok(Json(
        repo::platform_fetch(
            &format!("/internal/tenants/{t}/invoices/{id}/coupon"),
            reqwest::Method::POST,
            Some(json!({ "code": code })),
        )
        .await?,
    ))
}

/// POST /api/billing/invoices/{id}/proofs — Node spreads dto +
/// invoiceId; undefined optional fields dropped by JSON.stringify.
pub async fn submit_proof(
    State(_s): State<BillingState>,
    ctx: Option<Extension<TenantContext>>,
    Path(p1): Path<String>,
    Json(body): Json<SubmitProofBody>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    let id = parse_uuid(&p1)?;
    validate_proof(&body)?;
    let mut payload = json!({
        "methodId": body.method_id,
        "amount": body.amount,
        "transactionId": body.transaction_id,
        "invoiceId": id.to_string(),
    });
    if let Some(v) = &body.sender_number {
        payload["senderNumber"] = json!(v);
    }
    if let Some(v) = &body.note {
        payload["note"] = json!(v);
    }
    Ok(Json(
        repo::platform_fetch(
            &format!("/internal/tenants/{t}/proofs"),
            reqwest::Method::POST,
            Some(payload),
        )
        .await?,
    ))
}

/// GET /api/billing/invoices/{id}/pdf (platform-rendered PDF).
pub async fn invoice_pdf(
    State(_s): State<BillingState>,
    ctx: Option<Extension<TenantContext>>,
    Path(p1): Path<String>,
) -> Result<Response, ApiError> {
    let t = tenant(&ctx)?;
    let id = parse_uuid(&p1)?;
    let (bytes, filename) = repo::platform_pdf(t, id).await?;
    Ok((
        [
            (header::CONTENT_TYPE, "application/pdf".to_string()),
            (
                header::CONTENT_DISPOSITION,
                format!("attachment; filename=\"{filename}\""),
            ),
        ],
        bytes,
    )
        .into_response())
}
