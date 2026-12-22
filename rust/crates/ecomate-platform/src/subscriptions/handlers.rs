//! Billing handlers (wave 8 lane C): Node role gates first
//! (READ_ROLES reads, SUPERADMIN+BILLING writes; proof
//! approve/reject also SUPPORT in Node but stay 501 money legs),
//! then real SQL legs from repo.rs. Money-effect operations
//! (approve proof, create invoice/credit-note, enforcement
//! writes, invoice PDF) remain honest 501 — never fake.

use axum::Json;
use axum::extract::{Extension, Path, Query, State};
use ecomate_core::error::HttpError;
use serde_json::{Value, json};

use super::dto::{
    INVOICE_KINDS, INVOICE_STATUSES, ListQuery, PROOF_STATUSES, normalise_allowlist,
    normalise_status, opt_trimmed, search_term, validate_create_coupon, validate_method_fields,
};
use super::repo;
use crate::error::{ApiError, HandlerResult};
use crate::operator::{OperatorContext, READ_ROLES, WRITE_ROLES, require_read, require_roles};
use crate::state::PlatformState;
use crate::tenants::dto::{clamp_limit, clamp_page};

fn bad(message: impl Into<String>) -> ApiError {
    ApiError(HttpError::bad_request(message))
}

fn page_meta(data: Vec<Value>, page: i64, limit: i64, total: i64) -> Value {
    json!({
        "data": data,
        "meta": { "page": page, "limit": limit, "total": total,
                  "totalPages": (total + limit - 1) / limit }
    })
}

/// GET /api/billing/summary
pub async fn summary(
    State(state): State<PlatformState>,
    ctx: Option<Extension<OperatorContext>>,
) -> HandlerResult {
    let op = require_read(&ctx)?;
    let out = state
        .read(&op, "billing.summary", |conn| {
            Box::pin(async move { repo::summary(conn).await })
        })
        .await?;
    Ok(Json(out))
}

/// GET /api/billing/methods
pub async fn list_methods(
    State(state): State<PlatformState>,
    ctx: Option<Extension<OperatorContext>>,
) -> HandlerResult {
    let op = require_read(&ctx)?;
    let out = state
        .read(&op, "billing.methods", |conn| {
            Box::pin(async move { repo::list_methods(conn).await })
        })
        .await?;
    Ok(Json(Value::Array(out)))
}

/// POST /api/billing/methods
pub async fn create_method(
    State(state): State<PlatformState>,
    ctx: Option<Extension<OperatorContext>>,
    Json(body): Json<Value>,
) -> HandlerResult {
    let op = require_roles(&ctx, &WRITE_ROLES)?;
    validate_method_fields(&body, true).map_err(bad)?;
    let ty = body["type"].as_str().unwrap_or_default().to_string();
    let name = body["name"].as_str().unwrap_or_default().trim().to_string();
    let account_name = opt_trimmed(&body, "accountName");
    let account_number = opt_trimmed(&body, "accountNumber");
    let instructions = opt_trimmed(&body, "instructions");
    let qr = opt_trimmed(&body, "qrMediaUrl");
    let is_active = body
        .get("isActive")
        .and_then(Value::as_bool)
        .unwrap_or(true);
    let visibility = body
        .get("visibility")
        .and_then(Value::as_str)
        .unwrap_or("PUBLIC")
        .to_string();
    let sort_order = body.get("sortOrder").and_then(Value::as_i64).unwrap_or(0);
    let out = state
        .write(&op, "billing.method.create", |conn| {
            Box::pin(async move {
                repo::create_method(
                    conn,
                    &ty,
                    &name,
                    account_name.as_deref(),
                    account_number.as_deref(),
                    instructions.as_deref(),
                    qr.as_deref(),
                    is_active,
                    &visibility,
                    sort_order,
                )
                .await
            })
        })
        .await?;
    Ok(Json(out))
}

/// PATCH /api/billing/methods/{id}
pub async fn update_method(
    State(state): State<PlatformState>,
    ctx: Option<Extension<OperatorContext>>,
    Path(id): Path<String>,
    Json(body): Json<Value>,
) -> HandlerResult {
    let op = require_roles(&ctx, &WRITE_ROLES)?;
    validate_method_fields(&body, false).map_err(bad)?;
    let mut sets: Vec<(&'static str, Option<String>, &'static str)> = Vec::new();
    if let Some(v) = body.get("type") {
        sets.push((
            "type",
            v.as_str().map(str::to_string),
            "::\"PaymentMethodType\"",
        ));
    }
    if let Some(v) = body.get("name") {
        sets.push(("name", v.as_str().map(|s| s.trim().to_string()), ""));
    }
    for key in ["accountName", "accountNumber", "instructions", "qrMediaUrl"] {
        if body.get(key).is_some() {
            let col: &'static str = match key {
                "accountName" => "accountName",
                "accountNumber" => "accountNumber",
                "instructions" => "instructions",
                _ => "qrMediaUrl",
            };
            sets.push((col, opt_trimmed(&body, key), ""));
        }
    }
    if let Some(v) = body.get("isActive") {
        sets.push(("isActive", v.as_bool().map(|b| b.to_string()), "::boolean"));
    }
    if let Some(v) = body.get("visibility") {
        sets.push((
            "visibility",
            v.as_str().map(str::to_string),
            "::\"PaymentMethodVisibility\"",
        ));
    }
    if let Some(v) = body.get("sortOrder") {
        sets.push(("sortOrder", v.as_i64().map(|n| n.to_string()), "::int"));
    }
    let out = state
        .write(&op, "billing.method.update", |conn| {
            Box::pin(async move { repo::update_method(conn, &id, sets).await })
        })
        .await?;
    Ok(Json(out))
}

/// DELETE /api/billing/methods/{id}
pub async fn delete_method(
    State(state): State<PlatformState>,
    ctx: Option<Extension<OperatorContext>>,
    Path(id): Path<String>,
) -> HandlerResult {
    let op = require_roles(&ctx, &WRITE_ROLES)?;
    let out = state
        .write(&op, "billing.method.delete", |conn| {
            Box::pin(async move { repo::delete_method(conn, &id).await })
        })
        .await?;
    Ok(Json(out))
}

/// GET /api/billing/proofs
pub async fn list_proofs(
    State(state): State<PlatformState>,
    ctx: Option<Extension<OperatorContext>>,
    Query(q): Query<ListQuery>,
) -> HandlerResult {
    let op = require_read(&ctx)?;
    let page = clamp_page(q.page.as_deref());
    let limit = clamp_limit(q.limit.as_deref());
    let status = normalise_allowlist(
        Some(q.status.as_deref().unwrap_or("PENDING")),
        &PROOF_STATUSES,
        "Unknown payment proof status",
    )
    .map_err(bad)?
    .unwrap_or_else(|| "PENDING".to_string());
    let tenant_id = q.tenant_id.clone();
    let search = search_term(q.search.as_deref());
    let (data, total) = state
        .read(&op, "billing.proofs", |conn| {
            Box::pin(async move {
                repo::list_proofs(
                    conn,
                    &status,
                    tenant_id.as_deref(),
                    search.as_deref(),
                    limit,
                    (page - 1) * limit,
                )
                .await
            })
        })
        .await?;
    Ok(Json(page_meta(data, page, limit, total)))
}

/// GET /api/billing/proofs/{id}
pub async fn proof_detail(
    State(state): State<PlatformState>,
    ctx: Option<Extension<OperatorContext>>,
    Path(id): Path<String>,
) -> HandlerResult {
    let op = require_read(&ctx)?;
    let out = state
        .read(&op, "billing.proof", |conn| {
            Box::pin(async move { repo::proof_detail(conn, &id).await })
        })
        .await?;
    match out {
        Some(v) => Ok(Json(v)),
        None => Err(ApiError::not_found("Payment proof")),
    }
}

/// GET /api/billing/invoices
pub async fn list_invoices(
    State(state): State<PlatformState>,
    ctx: Option<Extension<OperatorContext>>,
    Query(q): Query<ListQuery>,
) -> HandlerResult {
    let op = require_read(&ctx)?;
    let page = clamp_page(q.page.as_deref());
    let limit = clamp_limit(q.limit.as_deref());
    let status = normalise_allowlist(
        q.status.as_deref(),
        &INVOICE_STATUSES,
        "Unknown invoice status",
    )
    .map_err(bad)?;
    let kind = normalise_allowlist(q.kind.as_deref(), &INVOICE_KINDS, "Unknown invoice kind")
        .map_err(bad)?;
    let tenant_id = q.tenant_id.clone();
    let search = search_term(q.search.as_deref());
    let (data, total) = state
        .read(&op, "billing.invoices", |conn| {
            Box::pin(async move {
                repo::list_invoices(
                    conn,
                    status.as_deref(),
                    kind.as_deref(),
                    tenant_id.as_deref(),
                    search.as_deref(),
                    limit,
                    (page - 1) * limit,
                )
                .await
            })
        })
        .await?;
    Ok(Json(page_meta(data, page, limit, total)))
}

/// GET /api/billing/invoices/{id}
pub async fn invoice_detail(
    State(state): State<PlatformState>,
    ctx: Option<Extension<OperatorContext>>,
    Path(id): Path<String>,
) -> HandlerResult {
    let op = require_read(&ctx)?;
    let out = state
        .read(&op, "billing.invoice", |conn| {
            Box::pin(async move { repo::invoice_detail(conn, &id).await })
        })
        .await?;
    match out {
        Some(v) => Ok(Json(v)),
        None => Err(ApiError::not_found("Invoice")),
    }
}

/// GET /api/billing/invoices/{id}/breakdown (Node shape; money
/// fields Number() display, trace = metadata).
pub async fn invoice_breakdown(
    State(state): State<PlatformState>,
    ctx: Option<Extension<OperatorContext>>,
    Path(id): Path<String>,
) -> HandlerResult {
    let op = require_read(&ctx)?;
    let detail = state
        .read(&op, "billing.invoice.breakdown", |conn| {
            Box::pin(async move { repo::invoice_detail(conn, &id).await })
        })
        .await?;
    let Some(detail) = detail else {
        return Err(ApiError::not_found("Invoice"));
    };
    let metadata = if detail["metadata"].is_object() {
        detail["metadata"].clone()
    } else {
        Value::Null
    };
    let lines: Vec<Value> = detail["lines"]
        .as_array()
        .map(|rows| {
            rows.iter()
                .map(|line| {
                    json!({
                        "id": line["id"],
                        "description": line["description"],
                        "quantity": crate::rowjson::num(crate::rowjson::money_f64(&line["quantity"])),
                        "unitPrice": crate::rowjson::num(crate::rowjson::money_f64(&line["unitPrice"])),
                        "amount": crate::rowjson::num(crate::rowjson::money_f64(&line["amount"])),
                    })
                })
                .collect()
        })
        .unwrap_or_default();
    Ok(Json(json!({
        "invoice": {
            "id": detail["id"],
            "number": detail["number"],
            "status": detail["status"],
            "kind": detail["kind"],
            "currency": detail["currency"],
            "tenantId": detail["tenantId"],
            "periodStart": detail["periodStart"],
            "periodEnd": detail["periodEnd"],
            "dueAt": detail["dueAt"],
            "subtotal": crate::rowjson::num(crate::rowjson::money_f64(&detail["subtotal"])),
            "discount": crate::rowjson::num(crate::rowjson::money_f64(&detail["discount"])),
            "tax": crate::rowjson::num(crate::rowjson::money_f64(&detail["tax"])),
            "total": crate::rowjson::num(crate::rowjson::money_f64(&detail["total"])),
            "paidAmount": detail["paidAmount"],
            "creditAmount": detail["creditAmount"],
            "remaining": detail["remaining"],
            "notes": detail["notes"],
        },
        "lines": lines,
        "trace": metadata,
        "midCycleCredit": if metadata["midCycleCredit"].is_number() {
            metadata["midCycleCredit"].clone()
        } else {
            Value::Null
        },
        "payments": detail["payments"],
        "creditNotes": detail["creditNotes"],
        "purchase": detail["purchase"],
    })))
}

/// GET /api/billing/payments
pub async fn list_payments(
    State(state): State<PlatformState>,
    ctx: Option<Extension<OperatorContext>>,
    Query(q): Query<ListQuery>,
) -> HandlerResult {
    let op = require_read(&ctx)?;
    let page = clamp_page(q.page.as_deref());
    let limit = clamp_limit(q.limit.as_deref());
    let tenant_id = q.tenant_id.clone();
    let search = search_term(q.search.as_deref());
    let (data, total) = state
        .read(&op, "billing.payments", |conn| {
            Box::pin(async move {
                repo::list_payments(
                    conn,
                    tenant_id.as_deref(),
                    search.as_deref(),
                    limit,
                    (page - 1) * limit,
                )
                .await
            })
        })
        .await?;
    Ok(Json(page_meta(data, page, limit, total)))
}

/// GET /api/billing/subscriptions
pub async fn list_subscriptions(
    State(state): State<PlatformState>,
    ctx: Option<Extension<OperatorContext>>,
    Query(q): Query<ListQuery>,
) -> HandlerResult {
    let op = require_read(&ctx)?;
    let page = clamp_page(q.page.as_deref());
    let limit = clamp_limit(q.limit.as_deref());
    let status = normalise_status(q.status.as_deref()).map_err(bad)?;
    let search = search_term(q.search.as_deref());
    let (data, total) = state
        .read(&op, "billing.subscriptions", |conn| {
            Box::pin(async move {
                repo::list_subscriptions(
                    conn,
                    status.as_deref(),
                    search.as_deref(),
                    limit,
                    (page - 1) * limit,
                )
                .await
            })
        })
        .await?;
    Ok(Json(page_meta(data, page, limit, total)))
}

/// GET /api/billing/credit-notes
pub async fn list_credit_notes(
    State(state): State<PlatformState>,
    ctx: Option<Extension<OperatorContext>>,
    Query(q): Query<ListQuery>,
) -> HandlerResult {
    let op = require_read(&ctx)?;
    let page = clamp_page(q.page.as_deref());
    let limit = clamp_limit(q.limit.as_deref());
    let tenant_id = q.tenant_id.clone();
    let search = search_term(q.search.as_deref());
    let (data, total) = state
        .read(&op, "billing.credit-notes", |conn| {
            Box::pin(async move {
                repo::list_credit_notes(
                    conn,
                    tenant_id.as_deref(),
                    search.as_deref(),
                    limit,
                    (page - 1) * limit,
                )
                .await
            })
        })
        .await?;
    Ok(Json(page_meta(data, page, limit, total)))
}

/// GET /api/billing/coupons
pub async fn list_coupons(
    State(state): State<PlatformState>,
    ctx: Option<Extension<OperatorContext>>,
    Query(q): Query<ListQuery>,
) -> HandlerResult {
    let op = require_read(&ctx)?;
    let page = clamp_page(q.page.as_deref());
    let limit = clamp_limit(q.limit.as_deref());
    let active = match q.active.as_deref() {
        Some("true") => Some(true),
        Some("false") => Some(false),
        _ => None,
    };
    let search = search_term(q.search.as_deref());
    let (data, total) = state
        .read(&op, "billing.coupons", |conn| {
            Box::pin(async move {
                repo::list_coupons(conn, active, search.as_deref(), limit, (page - 1) * limit).await
            })
        })
        .await?;
    Ok(Json(page_meta(data, page, limit, total)))
}

/// POST /api/billing/coupons
pub async fn create_coupon(
    State(state): State<PlatformState>,
    ctx: Option<Extension<OperatorContext>>,
    Json(body): Json<Value>,
) -> HandlerResult {
    let op = require_roles(&ctx, &WRITE_ROLES)?;
    let code = validate_create_coupon(&body).map_err(bad)?;
    let ty = body["type"].as_str().unwrap_or_default().to_string();
    let value = body["value"].as_f64().unwrap_or(0.0);
    let duration = body["duration"].as_str().unwrap_or_default().to_string();
    let duration_months = if duration == "MONTHS" {
        body.get("durationMonths").and_then(Value::as_i64)
    } else {
        None
    };
    let plan_ids: Vec<String> = body
        .get("planIds")
        .and_then(Value::as_array)
        .map(|rows| {
            rows.iter()
                .filter_map(|v| v.as_str().map(str::to_string))
                .collect()
        })
        .unwrap_or_default();
    let max_redemptions = body.get("maxRedemptions").and_then(Value::as_i64);
    let expires_at = body
        .get("expiresAt")
        .and_then(Value::as_str)
        .map(str::to_string);
    let is_active = body
        .get("isActive")
        .and_then(Value::as_bool)
        .unwrap_or(true);
    let out = state
        .write(&op, "billing.coupon.create", |conn| {
            Box::pin(async move {
                repo::create_coupon(
                    conn,
                    &code,
                    &ty,
                    value,
                    &duration,
                    duration_months,
                    &plan_ids,
                    max_redemptions,
                    expires_at.as_deref(),
                    is_active,
                )
                .await
            })
        })
        .await?;
    Ok(Json(out))
}

/// PATCH /api/billing/coupons/{id}
pub async fn update_coupon(
    State(state): State<PlatformState>,
    ctx: Option<Extension<OperatorContext>>,
    Path(id): Path<String>,
    Json(body): Json<Value>,
) -> HandlerResult {
    let op = require_roles(&ctx, &WRITE_ROLES)?;
    let is_active = body.get("isActive").and_then(Value::as_bool);
    let max_redemptions = body.get("maxRedemptions").and_then(Value::as_i64);
    let expires_at = body
        .get("expiresAt")
        .and_then(Value::as_str)
        .map(str::to_string);
    let out = state
        .write(&op, "billing.coupon.update", |conn| {
            Box::pin(async move {
                repo::update_coupon(conn, &id, is_active, max_redemptions, expires_at.as_deref())
                    .await
            })
        })
        .await?;
    Ok(Json(out))
}

/// GET /api/billing/enforcement/postpaid/{tenantId}
pub async fn list_grants(
    State(state): State<PlatformState>,
    ctx: Option<Extension<OperatorContext>>,
    Path(tenant_id): Path<String>,
) -> HandlerResult {
    let op = require_read(&ctx)?;
    let out = state
        .read(&op, "billing.enforcement.postpaid", |conn| {
            Box::pin(async move { repo::list_grants(conn, &tenant_id).await })
        })
        .await?;
    Ok(Json(Value::Array(out)))
}

/// GET /api/billing/enforcement/trusted-postpaid/{tenantId}
pub async fn trusted_status(
    State(state): State<PlatformState>,
    ctx: Option<Extension<OperatorContext>>,
    Path(tenant_id): Path<String>,
) -> HandlerResult {
    let op = require_read(&ctx)?;
    let out = state
        .read(&op, "billing.enforcement.trusted", |conn| {
            Box::pin(async move { repo::trusted_status(conn, &tenant_id).await })
        })
        .await?;
    Ok(Json(out))
}

/// GET /api/billing/enforcement/offers
pub async fn list_offers(
    State(state): State<PlatformState>,
    ctx: Option<Extension<OperatorContext>>,
    Query(q): Query<ListQuery>,
) -> HandlerResult {
    let op = require_read(&ctx)?;
    let active_only = q.active.as_deref() == Some("true");
    let out = state
        .read(&op, "billing.enforcement.offers", |conn| {
            Box::pin(async move { repo::list_offers(conn, active_only).await })
        })
        .await?;
    Ok(Json(Value::Array(out)))
}

/// GET /api/billing/enforcement/refunds
pub async fn list_refunds(
    State(state): State<PlatformState>,
    ctx: Option<Extension<OperatorContext>>,
    Query(q): Query<ListQuery>,
) -> HandlerResult {
    let op = require_read(&ctx)?;
    if let Some(s) = q.status.as_deref()
        && !["PENDING", "APPROVED", "REJECTED"].contains(&s)
    {
        return Err(bad(format!("Unknown refund status \"{s}\"")));
    }
    let status = q.status.clone();
    let out = state
        .read(&op, "billing.enforcement.refunds", |conn| {
            Box::pin(async move { repo::list_refunds(conn, status.as_deref()).await })
        })
        .await?;
    Ok(Json(Value::Array(out)))
}

/// GET /api/billing/enforcement/deposits
pub async fn list_deposits(
    State(state): State<PlatformState>,
    ctx: Option<Extension<OperatorContext>>,
    Query(q): Query<ListQuery>,
) -> HandlerResult {
    let op = require_read(&ctx)?;
    if let Some(s) = q.status.as_deref()
        && !["PENDING", "APPROVED", "REJECTED"].contains(&s)
    {
        return Err(bad(format!("Unknown deposit status \"{s}\"")));
    }
    let status = q.status.clone();
    let out = state
        .read(&op, "billing.enforcement.deposits", |conn| {
            Box::pin(async move { repo::list_deposits(conn, status.as_deref()).await })
        })
        .await?;
    Ok(Json(Value::Array(out)))
}

/// READ gate, then honest 501 (money-effect legs).
pub async fn read_np(ctx: Option<Extension<OperatorContext>>) -> HandlerResult {
    require_roles(&ctx, &READ_ROLES)?;
    Err(ApiError::not_ported("This billing operation"))
}

/// WRITE gate, then honest 501 (money-effect legs).
pub async fn write_np(ctx: Option<Extension<OperatorContext>>) -> HandlerResult {
    require_roles(&ctx, &WRITE_ROLES)?;
    Err(ApiError::not_ported("This billing operation"))
}

/// Proof approve/reject gate (Node also allows SUPPORT), then 501.
pub async fn proof_review_np(ctx: Option<Extension<OperatorContext>>) -> HandlerResult {
    require_roles(&ctx, &READ_ROLES)?;
    Err(ApiError::not_ported("This billing operation"))
}
