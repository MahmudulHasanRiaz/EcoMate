//! Wave 18 billing handlers: invoice create/PDF, trusted
//! enable/disable, offers create/apply. Role gates per Node
//! controllers (READ_ROLES pdf, SUPERADMIN+BILLING writes);
//! DTO bounds per create-invoice/enforcement DTOs, service
//! messages Node-exact where the service throws.

use axum::Json;
use axum::body::Bytes;
use axum::extract::{Extension, Path, State};
use axum::http::header;
use axum::response::{IntoResponse, Response};
use ecomate_core::error::HttpError;
use serde_json::Value;
use time::OffsetDateTime;

use super::repo_invoice::{self, Line};
use super::repo_money::{fmt_poisha, parse_poisha, wall_text};
use super::repo_offers;
use crate::error::{ApiError, HandlerResult};
use crate::operator::{OperatorContext, READ_ROLES, WRITE_ROLES, require_roles};
use crate::state::PlatformState;

fn bad(message: impl Into<String>) -> ApiError {
    ApiError(HttpError::bad_request(message))
}

fn body_str(body: &Value, key: &str) -> Option<String> {
    body.get(key).and_then(Value::as_str).map(str::to_string)
}

/// Exact poisha from a JSON number field with DTO bounds
/// (min/max in poisha, maxDecimalPlaces 2 on the decimal text).
fn money_field(body: &Value, key: &str, min: i128, max: i128) -> Result<Option<i128>, ApiError> {
    let Some(v) = body.get(key).filter(|v| !v.is_null()) else {
        return Ok(None);
    };
    let Some(n) = v.as_f64().filter(|n| n.is_finite()) else {
        return Err(bad(format!("{key} must be a number")));
    };
    let _ = n;
    let text = v.to_string();
    let frac = text.split('.').nth(1).map_or(0, |f| {
        f.trim_end_matches(|c: char| !c.is_ascii_digit()).len()
    });
    let poisha = parse_poisha(&text);
    if frac > 2 || !(min..=max).contains(&poisha) {
        return Err(bad(format!(
            "{key} must be between {} and {} with at most 2 decimal places",
            fmt_poisha(min),
            fmt_poisha(max)
        )));
    }
    Ok(Some(poisha))
}

/// ISO date/datetime -> UTC wall text (Node `new Date(dto.x)`).
fn date_field(body: &Value, key: &str) -> Result<Option<String>, ApiError> {
    let Some(raw) = body.get(key).filter(|v| !v.is_null()) else {
        return Ok(None);
    };
    let Some(text) = raw.as_str() else {
        return Err(bad(format!("{key} must be a valid date")));
    };
    parse_date(text)
        .map(|t| Some(wall_text(t)))
        .ok_or_else(|| bad(format!("{key} must be a valid date")))
}

fn parse_date(text: &str) -> Option<OffsetDateTime> {
    let t = text.trim();
    if let Ok(parsed) = OffsetDateTime::parse(t, &time::format_description::well_known::Rfc3339) {
        return Some(parsed.to_offset(time::UtcOffset::UTC));
    }
    // Date-only (IsDateString allows it): midnight UTC.
    OffsetDateTime::parse(
        &format!("{t}T00:00:00Z"),
        &time::format_description::well_known::Rfc3339,
    )
    .ok()
}

fn uuid_field(body: &Value, key: &str, required: bool) -> Result<Option<String>, ApiError> {
    match body_str(body, key) {
        Some(v) if uuid::Uuid::parse_str(&v).is_ok() => Ok(Some(v)),
        Some(_) => Err(bad(format!("{key} must be a UUID"))),
        None if required => Err(bad(format!("{key} must be a UUID"))),
        None => Ok(None),
    }
}

/// POST /api/billing/invoices
pub async fn create_invoice(
    State(state): State<PlatformState>,
    ctx: Option<Extension<OperatorContext>>,
    Json(body): Json<Value>,
) -> HandlerResult {
    let op = require_roles(&ctx, &WRITE_ROLES)?;
    let tenant_id = uuid_field(&body, "tenantId", true)?.unwrap_or_default();
    let subscription_id = uuid_field(&body, "subscriptionId", false)?;
    let raw_lines = body
        .get("lines")
        .and_then(Value::as_array)
        .filter(|rows| (1..=200).contains(&rows.len()))
        .ok_or_else(|| bad("lines must contain 1-200 items"))?;
    let mut lines: Vec<Line> = Vec::new();
    for row in raw_lines {
        let description = row
            .get("description")
            .and_then(Value::as_str)
            .filter(|d| (1..=200).contains(&d.chars().count()))
            .ok_or_else(|| bad("line description must be 1-200 characters"))?
            .trim()
            .to_string();
        let quantity = match row.get("quantity").filter(|v| !v.is_null()) {
            Some(v) => v
                .as_i64()
                .filter(|q| (1..=10_000).contains(q))
                .ok_or_else(|| bad("line quantity must be an integer 1-10000"))?,
            None => 1,
        };
        let unit = money_field(row, "unitPrice", 0, 99_999_999_900)?
            .ok_or_else(|| bad("line unitPrice is required"))?;
        lines.push(Line {
            description,
            quantity,
            unit_poisha: unit,
        });
    }
    let discount = money_field(&body, "discount", 0, 99_999_999_900)?.unwrap_or(0);
    let tax_rate = money_field(&body, "taxRatePercent", 0, 10_000)?.map(fmt_poisha);
    let due = date_field(&body, "dueAt")?;
    let period_start = date_field(&body, "periodStart")?;
    let period_end = date_field(&body, "periodEnd")?;
    let notes = match body.get("notes").filter(|v| !v.is_null()) {
        Some(v) => Some(
            v.as_str()
                .filter(|n| n.chars().count() <= 1000)
                .ok_or_else(|| bad("notes must be a string of at most 1000 characters"))?
                .to_string(),
        ),
        None => None,
    };
    let out = state
        .write(&op, "billing.invoice.create", |conn| {
            Box::pin(async move {
                repo_invoice::create_invoice(
                    conn,
                    &tenant_id,
                    subscription_id.as_deref(),
                    lines,
                    discount,
                    tax_rate,
                    due,
                    period_start,
                    period_end,
                    notes,
                )
                .await
            })
        })
        .await?;
    Ok(Json(out))
}

/// GET /api/billing/invoices/{id}/pdf — real PDF bytes,
/// Node StreamableFile contract: application/pdf +
/// attachment; filename="invoice-<number>.pdf".
pub async fn invoice_pdf(
    State(state): State<PlatformState>,
    ctx: Option<Extension<OperatorContext>>,
    Path(id): Path<String>,
) -> Result<Response, ApiError> {
    let op = require_roles(&ctx, &READ_ROLES)?;
    let out = state
        .read(&op, "billing.invoice.pdf", |conn| {
            Box::pin(async move { repo_invoice::invoice_pdf(conn, &id).await })
        })
        .await?;
    let Some((filename, bytes)) = out else {
        return Err(ApiError(HttpError::not_found("Invoice not found")));
    };
    Ok((
        [
            (header::CONTENT_TYPE, "application/pdf".to_string()),
            (
                header::CONTENT_DISPOSITION,
                format!("attachment; filename=\"{filename}\""),
            ),
        ],
        Bytes::from(bytes),
    )
        .into_response())
}

/// POST /api/billing/enforcement/trusted-postpaid/enable
pub async fn enable_trusted(
    State(state): State<PlatformState>,
    ctx: Option<Extension<OperatorContext>>,
    Json(body): Json<Value>,
) -> HandlerResult {
    let op = require_roles(&ctx, &WRITE_ROLES)?;
    let tenant_id = uuid_field(&body, "tenantId", true)?.unwrap_or_default();
    let estimate = money_field(&body, "initialDeposit", 0, 99_999_999_900)?
        .ok_or_else(|| bad("Initial deposit must be a number of 0 or more"))?;
    let reason = body_str(&body, "reason");
    let actor = op.id.clone();
    let out = state
        .write(&op, "billing.trusted_postpaid.enabled", |conn| {
            Box::pin(async move {
                repo_offers::enable_trusted(conn, &tenant_id, estimate, &actor, reason.as_deref())
                    .await
            })
        })
        .await?;
    Ok(Json(out))
}

/// POST /api/billing/enforcement/trusted-postpaid/disable
pub async fn disable_trusted(
    State(state): State<PlatformState>,
    ctx: Option<Extension<OperatorContext>>,
    Json(body): Json<Value>,
) -> HandlerResult {
    let op = require_roles(&ctx, &WRITE_ROLES)?;
    let tenant_id = uuid_field(&body, "tenantId", true)?.unwrap_or_default();
    let actor = op.id.clone();
    let out = state
        .write(&op, "billing.trusted_postpaid.disabled", |conn| {
            Box::pin(async move { repo_offers::disable_trusted(conn, &tenant_id, &actor).await })
        })
        .await?;
    Ok(Json(out))
}

/// POST /api/billing/enforcement/offers (OffersService.createOffer
/// validation order/messages, then the coupon insert leg).
pub async fn create_offer(
    State(state): State<PlatformState>,
    ctx: Option<Extension<OperatorContext>>,
    Json(body): Json<Value>,
) -> HandlerResult {
    let op = require_roles(&ctx, &WRITE_ROLES)?;
    let kind = body_str(&body, "kind").unwrap_or_default();
    if !["coupon", "flat_campaign", "free_months", "promo"].contains(&kind.as_str()) {
        return Err(bad(
            "kind must be one of coupon, flat_campaign, free_months, promo",
        ));
    }
    let ty = body_str(&body, "type").unwrap_or_default();
    if !["PERCENT", "FIXED"].contains(&ty.as_str()) {
        return Err(bad("type must be PERCENT or FIXED"));
    }
    let value = money_field(&body, "value", 1, 99_999_999_900)?
        .ok_or_else(|| bad("value must be a number"))?;
    let duration_months = match body.get("durationMonths").filter(|v| !v.is_null()) {
        Some(v) => Some(
            v.as_i64()
                .filter(|n| (1..=120).contains(n))
                .ok_or_else(|| bad("durationMonths must be an integer 1-120"))?,
        ),
        None => None,
    };
    let code = body_str(&body, "code")
        .unwrap_or_default()
        .trim()
        .to_uppercase();
    if code.is_empty() {
        return Err(bad("Offer code is required"));
    }
    if kind == "free_months" {
        if ty != "PERCENT" || value != 10_000 {
            return Err(bad("A free-months offer is a 100% PERCENT coupon"));
        }
        if duration_months.is_none() {
            return Err(bad(
                "A free-months offer needs durationMonths between 1 and 120",
            ));
        }
    }
    if ty == "PERCENT" && (value <= 0 || value > 10_000) {
        return Err(bad("Percent offers must be between 1 and 100"));
    }
    if ty == "FIXED" && value < 0 {
        return Err(bad("Fixed offers cannot be negative"));
    }
    let expires_raw = body_str(&body, "expiresAt");
    if (kind == "flat_campaign" || kind == "promo") && expires_raw.is_none() {
        return Err(bad(if kind == "flat_campaign" {
            "A flat campaign needs an expiry date"
        } else {
            "A promo needs an expiry date"
        }));
    }
    let expires_wall = match &expires_raw {
        Some(raw) => {
            let parsed = parse_date(raw).ok_or_else(|| bad("expiresAt must be a valid date"))?;
            if parsed <= OffsetDateTime::now_utc() {
                return Err(bad("expiresAt must be in the future"));
            }
            Some(wall_text(parsed))
        }
        None => None,
    };
    let plan_ids: Vec<String> = match body.get("planIds").filter(|v| !v.is_null()) {
        Some(v) => v
            .as_array()
            .filter(|rows| rows.iter().all(Value::is_string))
            .map(|rows| {
                rows.iter()
                    .filter_map(|r| r.as_str().map(str::to_string))
                    .collect()
            })
            .ok_or_else(|| bad("planIds must be an array of strings"))?,
        None => Vec::new(),
    };
    let max_redemptions = match body.get("maxRedemptions").filter(|v| !v.is_null()) {
        Some(v) => Some(
            v.as_i64()
                .filter(|n| *n >= 1)
                .ok_or_else(|| bad("maxRedemptions must be an integer of 1 or more"))?,
        ),
        None => None,
    };
    let duration = if kind == "free_months" || duration_months.is_some() {
        "MONTHS"
    } else {
        "ONCE"
    }
    .to_string();
    let out = state
        .write(&op, "billing.offer.create", |conn| {
            Box::pin(async move {
                repo_offers::create_offer(
                    conn,
                    &code,
                    &ty,
                    value,
                    &duration,
                    duration_months,
                    &plan_ids,
                    max_redemptions,
                    expires_wall,
                )
                .await
            })
        })
        .await?;
    Ok(Json(out))
}

/// POST /api/billing/enforcement/invoices/{invoiceId}/offers
pub async fn apply_offer(
    State(state): State<PlatformState>,
    ctx: Option<Extension<OperatorContext>>,
    Path(invoice_id): Path<String>,
    Json(body): Json<Value>,
) -> HandlerResult {
    let op = require_roles(&ctx, &WRITE_ROLES)?;
    let code = body_str(&body, "code")
        .ok_or_else(|| bad("code must be a string"))?
        .trim()
        .to_uppercase();
    let out = state
        .write(&op, "billing.offer.redeemed", |conn| {
            Box::pin(async move { repo_offers::apply_offer(conn, &invoice_id, &code).await })
        })
        .await?;
    Ok(Json(out))
}

/// POST /api/billing/invoices/{id}/record-payment (WRITE_ROLES)
/// Body: {amount, methodId?, reference?, receivedAt?}
pub async fn record_payment(
    State(state): State<PlatformState>,
    ctx: Option<Extension<OperatorContext>>,
    Path(id): Path<String>,
    Json(body): Json<Value>,
) -> HandlerResult {
    let op = require_roles(&ctx, &WRITE_ROLES)?;
    if uuid::Uuid::parse_str(&id).is_err() {
        return Err(bad("id must be a UUID"));
    }
    let amount = money_field(&body, "amount", 1, 99_999_999_900)?
        .ok_or_else(|| bad("amount is required"))?;
    let method_id = body_str(&body, "methodId").filter(|v| !v.trim().is_empty());
    if let Some(mid) = &method_id
        && uuid::Uuid::parse_str(mid).is_err()
    {
        return Err(bad("methodId must be a UUID"));
    }
    let reference = body_str(&body, "reference")
        .map(|v| v.trim().to_string())
        .filter(|v| !v.is_empty());
    if reference
        .as_deref()
        .is_some_and(|v| v.chars().count() > 200)
    {
        return Err(bad("reference must be at most 200 characters"));
    }
    let received_at = date_field(&body, "receivedAt")?;
    let actor = op.id.clone();
    let invoice_id = id.clone();
    let out = state
        .write_audited(
            &op,
            "billing.invoice.payment.record",
            crate::audit::record::AuditEvent {
                entity: Some("Invoice".into()),
                entity_id: Some(id.clone()),
                ..Default::default()
            },
            |conn| {
                Box::pin(async move {
                    super::repo_money::record_payment(
                        conn,
                        &id,
                        amount,
                        method_id.as_deref(),
                        reference.as_deref(),
                        received_at.as_deref(),
                        &actor,
                    )
                    .await
                })
            },
        )
        .await?;
    Ok(Json(invoice_with(&state, &op, &invoice_id, out).await?))
}

/// POST /api/billing/invoices/{id}/void (WRITE_ROLES)
pub async fn void_invoice(
    State(state): State<PlatformState>,
    ctx: Option<Extension<OperatorContext>>,
    Path(id): Path<String>,
) -> HandlerResult {
    let op = require_roles(&ctx, &WRITE_ROLES)?;
    if uuid::Uuid::parse_str(&id).is_err() {
        return Err(bad("id must be a UUID"));
    }
    let invoice_id = id.clone();
    let out = state
        .write_audited(
            &op,
            "billing.invoice.void",
            crate::audit::record::AuditEvent {
                entity: Some("Invoice".into()),
                entity_id: Some(id.clone()),
                ..Default::default()
            },
            |conn| Box::pin(async move { super::repo_money::void_invoice(conn, &id).await }),
        )
        .await?;
    Ok(Json(invoice_with(&state, &op, &invoice_id, out).await?))
}

/// DELETE /api/billing/invoices/{id} (WRITE_ROLES, draft only)
pub async fn delete_invoice(
    State(state): State<PlatformState>,
    ctx: Option<Extension<OperatorContext>>,
    Path(id): Path<String>,
) -> HandlerResult {
    let op = require_roles(&ctx, &WRITE_ROLES)?;
    if uuid::Uuid::parse_str(&id).is_err() {
        return Err(bad("id must be a UUID"));
    }
    let out = state
        .write_audited(
            &op,
            "billing.invoice.delete",
            crate::audit::record::AuditEvent {
                entity: Some("Invoice".into()),
                entity_id: Some(id.clone()),
                ..Default::default()
            },
            |conn| Box::pin(async move { super::repo_money::delete_invoice(conn, &id).await }),
        )
        .await?;
    Ok(Json(out))
}

/// Merge an op summary into the full invoice detail (FE expects
/// the Invoice object back from void/payment).
async fn invoice_with(
    state: &PlatformState,
    op: &OperatorContext,
    id: &str,
    summary: Value,
) -> Result<Value, ApiError> {
    let id_owned = id.to_string();
    let detail = state
        .read(op, "billing.invoice.read", |conn| {
            Box::pin(async move { super::repo::invoice_detail(conn, &id_owned).await })
        })
        .await?;
    let mut out = detail.unwrap_or_else(|| serde_json::json!({}));
    if let (Some(obj), Some(extra)) = (out.as_object_mut(), summary.as_object()) {
        for (k, v) in extra {
            obj.entry(k.clone()).or_insert_with(|| v.clone());
        }
        // Op fields that must reflect post-op state.
        for key in [
            "status",
            "effectiveStatus",
            "remaining",
            "paidAmount",
            "creditAmount",
        ] {
            if let Some(v) = extra.get(key) {
                obj.insert(key.into(), v.clone());
            }
        }
    }
    Ok(out)
}
