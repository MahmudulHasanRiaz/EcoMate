//! Billing handlers (wave 8 lane C + wave 14 money legs):
//! Node role gates first (READ_ROLES reads, SUPERADMIN+BILLING
//! writes; proof approve/reject also SUPPORT), then real SQL
//! legs from repo.rs / repo_money.rs. Wave-18 legs live in
//! handlers_wave18.rs.

use axum::Json;
use axum::extract::{Extension, Path, Query, State};
use ecomate_core::error::HttpError;
use serde_json::{Value, json};

use super::dto::{
    INVOICE_KINDS, INVOICE_STATUSES, ListQuery, PROOF_STATUSES, normalise_allowlist,
    normalise_status, opt_trimmed, search_term, validate_create_coupon, validate_method_fields,
};
use super::{repo, repo_money};
use crate::audit::record::AuditEvent;
use crate::error::{ApiError, HandlerResult};
use crate::operator::{OperatorContext, WRITE_ROLES, require_read, require_roles};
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

/// DELETE /api/billing/coupons/{id}
pub async fn delete_coupon(
    State(state): State<PlatformState>,
    ctx: Option<Extension<OperatorContext>>,
    Path(id): Path<String>,
) -> HandlerResult {
    let op = require_roles(&ctx, &WRITE_ROLES)?;
    let out = state
        .write(&op, "billing.coupon.delete", |conn| {
            Box::pin(async move { repo::delete_coupon(conn, &id).await })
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

const PROOF_ROLES: [&str; 3] = ["SUPERADMIN", "BILLING", "SUPPORT"];
const METER_KEYS: [&str; 8] = [
    "orders",
    "storage_gb_months",
    "events",
    "swu",
    "sms",
    "email",
    "conversations",
    "sessions",
];

fn body_str(body: &Value, key: &str) -> Option<String> {
    body.get(key).and_then(Value::as_str).map(str::to_string)
}

/// POST /api/billing/proofs/{id}/approve
pub async fn approve_proof(
    State(state): State<PlatformState>,
    ctx: Option<Extension<OperatorContext>>,
    Path(id): Path<String>,
) -> HandlerResult {
    let op = require_roles(&ctx, &PROOF_ROLES)?;
    let actor = op.id.clone();
    let out = state
        .write(&op, "billing.proof.approve", |conn| {
            Box::pin(async move { repo_money::approve_proof(conn, &id, &actor).await })
        })
        .await?;
    Ok(Json(out))
}

/// POST /api/billing/proofs/{id}/reject
pub async fn reject_proof(
    State(state): State<PlatformState>,
    ctx: Option<Extension<OperatorContext>>,
    Path(id): Path<String>,
    Json(body): Json<Value>,
) -> HandlerResult {
    let op = require_roles(&ctx, &PROOF_ROLES)?;
    let reason = body_str(&body, "reason").unwrap_or_default();
    let clean = reason.trim().to_string();
    if clean.len() < 3 {
        return Err(bad("A rejection reason is required"));
    }
    let actor = op.id.clone();
    let out = state
        .write(&op, "billing.proof.reject", |conn| {
            Box::pin(async move { repo_money::reject_proof(conn, &id, &clean, &actor).await })
        })
        .await?;
    Ok(Json(out))
}

/// POST /api/billing/credit-notes
pub async fn create_credit_note(
    State(state): State<PlatformState>,
    ctx: Option<Extension<OperatorContext>>,
    Json(body): Json<Value>,
) -> HandlerResult {
    let op = require_roles(&ctx, &WRITE_ROLES)?;
    let tenant_id = body_str(&body, "tenantId").unwrap_or_default();
    if uuid::Uuid::parse_str(&tenant_id).is_err() {
        return Err(bad("tenantId must be a UUID"));
    }
    let amount_raw = body.get("amount").cloned().unwrap_or(Value::Null);
    let amount_text = match &amount_raw {
        Value::Number(n) => n.to_string(),
        _ => return Err(bad("amount must be a number")),
    };
    let amount = repo_money::parse_poisha(&amount_text);
    // DTO: maxDecimalPlaces 2, min 0.01, max 999999999 — exact check
    // on the decimal text, never f64.
    let frac_digits = amount_text.split('.').nth(1).map_or(0, |f| {
        f.trim_end_matches(|c: char| !c.is_ascii_digit()).len()
    });
    if frac_digits > 2 || !(1..=99_999_999_900).contains(&amount) {
        return Err(bad(
            "amount must be between 0.01 and 999999999 with at most 2 decimal places",
        ));
    }
    let reason = body_str(&body, "reason").unwrap_or_default();
    if !(3..=500).contains(&reason.chars().count()) {
        return Err(bad("reason must be 3-500 characters"));
    }
    let currency = body_str(&body, "currency")
        .filter(|c| c.chars().count() == 3)
        .map(|c| c.to_uppercase())
        .unwrap_or_else(|| "BDT".to_string());
    if body.get("currency").is_some_and(|c| !c.is_null())
        && body_str(&body, "currency").is_none_or(|c| c.chars().count() != 3)
    {
        return Err(bad("currency must be 3 characters"));
    }
    let applied = body_str(&body, "appliedInvoiceId");
    if let Some(a) = &applied
        && uuid::Uuid::parse_str(a).is_err()
    {
        return Err(bad("appliedInvoiceId must be a UUID"));
    }
    let reason = reason.trim().to_string();
    let out = state
        .write_audited(
            &op,
            "billing.credit_note.create",
            AuditEvent::tenant(tenant_id.clone(), "Tenant", tenant_id.clone()),
            |conn| {
                Box::pin(async move {
                    repo_money::create_credit_note(
                        conn,
                        &tenant_id,
                        amount,
                        &currency,
                        &reason,
                        applied.as_deref(),
                    )
                    .await
                })
            },
        )
        .await?;
    Ok(Json(out))
}

async fn grant_revoke(
    state: PlatformState,
    ctx: Option<Extension<OperatorContext>>,
    body: Value,
    grant: bool,
) -> HandlerResult {
    let op = require_roles(&ctx, &WRITE_ROLES)?;
    let tenant_id = body_str(&body, "tenantId").unwrap_or_default();
    let metric = body_str(&body, "metric").unwrap_or_default();
    if tenant_id.is_empty() || metric.is_empty() {
        return Err(bad("tenantId and metric are required"));
    }
    if grant && metric != "*" && !METER_KEYS.contains(&metric.as_str()) {
        return Err(bad(format!(
            "Unknown meter \"{metric}\" — grant a known meter key or \"*\""
        )));
    }
    let reason = body_str(&body, "reason");
    let actor = op.id.clone();
    let purpose = if grant {
        "billing.postpaid.granted"
    } else {
        "billing.postpaid.revoked"
    };
    let out = state
        .write_audited(
            &op,
            purpose,
            AuditEvent::tenant(tenant_id.clone(), "Tenant", tenant_id.clone()),
            |conn| {
                Box::pin(async move {
                    if grant {
                        repo_money::grant_postpaid(
                            conn,
                            &tenant_id,
                            &metric,
                            &actor,
                            reason.as_deref(),
                        )
                        .await
                    } else {
                        repo_money::revoke_postpaid(conn, &tenant_id, &metric, &actor).await
                    }
                })
            },
        )
        .await?;
    Ok(Json(out))
}

/// POST /api/billing/enforcement/postpaid/grant
pub async fn grant_postpaid(
    State(state): State<PlatformState>,
    ctx: Option<Extension<OperatorContext>>,
    Json(body): Json<Value>,
) -> HandlerResult {
    grant_revoke(state, ctx, body, true).await
}

/// POST /api/billing/enforcement/postpaid/revoke
pub async fn revoke_postpaid(
    State(state): State<PlatformState>,
    ctx: Option<Extension<OperatorContext>>,
    Json(body): Json<Value>,
) -> HandlerResult {
    grant_revoke(state, ctx, body, false).await
}

fn review_parts(body: &Value) -> Result<(String, Option<String>), ApiError> {
    let decision = body_str(body, "decision").unwrap_or_default();
    if decision != "APPROVED" && decision != "REJECTED" {
        return Err(bad("decision must be APPROVED or REJECTED"));
    }
    Ok((decision, body_str(body, "rejectionReason")))
}

/// POST /api/billing/enforcement/refunds/{id}/review
pub async fn review_refund(
    State(state): State<PlatformState>,
    ctx: Option<Extension<OperatorContext>>,
    Path(id): Path<String>,
    Json(body): Json<Value>,
) -> HandlerResult {
    let op = require_roles(&ctx, &WRITE_ROLES)?;
    let (decision, reason) = review_parts(&body)?;
    let actor = op.id.clone();
    let out = state
        .write(&op, "billing.refund.review", |conn| {
            Box::pin(async move {
                repo_money::review_refund(conn, &id, &decision, &actor, reason.as_deref()).await
            })
        })
        .await?;
    Ok(Json(out))
}

/// POST /api/billing/enforcement/deposits/{id}/review
pub async fn review_deposit(
    State(state): State<PlatformState>,
    ctx: Option<Extension<OperatorContext>>,
    Path(id): Path<String>,
    Json(body): Json<Value>,
) -> HandlerResult {
    let op = require_roles(&ctx, &WRITE_ROLES)?;
    let (decision, reason) = review_parts(&body)?;
    let actor = op.id.clone();
    let out = state
        .write(&op, "billing.deposit.review", |conn| {
            Box::pin(async move {
                repo_money::review_deposit(conn, &id, &decision, &actor, reason.as_deref()).await
            })
        })
        .await?;
    Ok(Json(out))
}
