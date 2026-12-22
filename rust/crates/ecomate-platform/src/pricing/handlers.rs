//! Pricing handlers (wave 8 lane C). Ported: add-ons
//! list/attached/listAttached, tenant pricing-overrides list,
//! blocking-override get, purchases list, rate-cards
//! latest/effective/history/publish/activate-due,
//! commercial-config effective/by-version/history/frozen/
//! cancel/reject. Honest 501: add-on writes + attach family,
//! pricing-preview, basket, commercial propose/approve/
//! activate/preview, margin (Node gates READ incl. what-if/
//! floor-check — fixed here), override/blocking writes,
//! purchase create/cancel.

use axum::Json;
use axum::extract::{Extension, Path, Query, State};
use ecomate_core::error::HttpError;
use serde::Deserialize;
use serde_json::{Value, json};

use super::dto::include_inactive;
use super::repo;
use crate::error::{ApiError, HandlerResult};
use crate::internal::registry::{
    parse_pricing_slice, resolve_blocked_areas, resolve_blocking_config,
};
use crate::operator::{
    OperatorContext, READ_ROLES, SUPERADMIN_ONLY, WRITE_ROLES, require_read, require_roles,
};
use crate::rowjson::{money_f64, num};
use crate::state::PlatformState;

/// Query params used by pricing reads.
#[derive(Debug, Default, Deserialize)]
pub struct PricingQuery {
    /// Add-ons includeInactive (literal 'true').
    #[serde(rename = "includeInactive")]
    pub include_inactive: Option<String>,
    /// Purchases status filter.
    pub status: Option<String>,
}

fn bad(message: impl Into<String>) -> ApiError {
    ApiError(HttpError::bad_request(message))
}

/// GET /api/add-ons
pub async fn list_add_ons(
    State(state): State<PlatformState>,
    ctx: Option<Extension<OperatorContext>>,
    Query(q): Query<PricingQuery>,
) -> HandlerResult {
    let op = require_read(&ctx)?;
    let include = include_inactive(q.include_inactive.as_deref());
    let out = state
        .read(&op, "pricing.add-ons", |conn| {
            Box::pin(async move { repo::list_add_ons(conn, include).await })
        })
        .await?;
    Ok(Json(Value::Array(out)))
}

/// GET /api/add-ons/{id}/attached-tenants
pub async fn attached_tenants(
    State(state): State<PlatformState>,
    ctx: Option<Extension<OperatorContext>>,
    Path(id): Path<String>,
) -> HandlerResult {
    let op = require_read(&ctx)?;
    let out = state
        .read(&op, "pricing.add-on.attached", |conn| {
            Box::pin(async move { repo::attached_tenants(conn, &id).await })
        })
        .await?;
    match out {
        Some(v) => Ok(Json(v)),
        None => Err(ApiError::not_found("Add-on")),
    }
}

/// GET /api/tenants/{id}/add-ons
pub async fn list_attached(
    State(state): State<PlatformState>,
    ctx: Option<Extension<OperatorContext>>,
    Path(id): Path<String>,
) -> HandlerResult {
    let op = require_read(&ctx)?;
    let out = state
        .read(&op, "pricing.tenant.add-ons", |conn| {
            Box::pin(async move { repo::list_attached(conn, &id).await })
        })
        .await?;
    match out {
        Some(rows) => Ok(Json(Value::Array(rows))),
        None => Err(ApiError::not_found("Tenant")),
    }
}

/// GET /api/tenants/{id}/pricing-overrides (planValues from the
/// plan pricing document; feature:<key> planValue from
/// featurePrices).
pub async fn list_overrides(
    State(state): State<PlatformState>,
    ctx: Option<Extension<OperatorContext>>,
    Path(id): Path<String>,
) -> HandlerResult {
    let op = require_read(&ctx)?;
    let tenant_id = id.clone();
    let (tenant, overrides) = state
        .read(&op, "pricing.overrides", |conn| {
            Box::pin(async move {
                let tenant = repo::tenant_pricing_doc(conn, &tenant_id).await?;
                let overrides = if tenant.is_some() {
                    repo::tenant_overrides(conn, &tenant_id).await?
                } else {
                    Vec::new()
                };
                Ok::<_, ApiError>((tenant, overrides))
            })
        })
        .await?;
    let Some(tenant) = tenant else {
        return Err(ApiError::not_found("Tenant"));
    };
    let pricing = &tenant["pricing"];
    let slice = parse_pricing_slice(pricing);
    let per_order = slice.metering.as_ref().map(|m| m.rate_per_unit);
    let minimum = slice.metering.as_ref().and_then(|m| m.minimum_monthly);
    let base_fee = slice.base_fee.as_ref().map(|(amount, _)| *amount);
    let feature_price = |key: &str| -> Option<f64> {
        pricing["featurePrices"]
            .as_array()?
            .iter()
            .find(|e| e["featureKey"].as_str() == Some(key))
            .and_then(|e| e["amount"].as_f64())
    };
    let rows: Vec<Value> = overrides
        .iter()
        .map(|row| {
            let key = row["key"].as_str().unwrap_or_default();
            let plan_value = if key == "per_order_rate" {
                per_order
            } else if key == "base_fee" {
                base_fee
            } else if let Some(feature) = key.strip_prefix("feature:") {
                feature_price(feature)
            } else {
                minimum
            };
            json!({
                "key": row["key"],
                "value": num(money_f64(&row["value"])),
                "note": row["note"],
                "createdBy": row["createdBy"],
                "updatedBy": row["updatedBy"],
                "updatedAt": row["updatedAt"],
                "planValue": plan_value.map_or(Value::Null, num),
            })
        })
        .collect();
    Ok(Json(json!({
        "tenantId": id,
        "planValues": {
            "per_order_rate": per_order.map_or(Value::Null, num),
            "minimum_monthly": minimum.map_or(Value::Null, num),
            "base_fee": base_fee.map_or(Value::Null, num),
        },
        "overrides": rows,
    })))
}

/// GET /api/tenants/{id}/blocking-override
pub async fn get_blocking_override(
    State(state): State<PlatformState>,
    ctx: Option<Extension<OperatorContext>>,
    Path(id): Path<String>,
) -> HandlerResult {
    let op = require_read(&ctx)?;
    let tenant_id = id.clone();
    let tenant = state
        .read(&op, "pricing.blocking", |conn| {
            Box::pin(async move { repo::tenant_pricing_doc(conn, &tenant_id).await })
        })
        .await?;
    let Some(tenant) = tenant else {
        return Err(ApiError::not_found("Tenant"));
    };
    let slice = parse_pricing_slice(&tenant["pricing"]);
    let override_row = &tenant["blockingOverride"];
    let override_areas: Vec<String> = override_row["blockedAreas"]
        .as_array()
        .map(|rows| {
            rows.iter()
                .filter_map(|v| v.as_str().map(str::to_string))
                .collect()
        })
        .unwrap_or_default();
    let config = resolve_blocking_config(
        slice.blocking.as_ref(),
        if override_row.is_null() {
            None
        } else {
            Some((
                override_row["mode"].as_str().unwrap_or("grace_then_block"),
                override_areas.as_slice(),
            ))
        },
    );
    let grace_ms = tenant["graceEndsAt"].as_str().map(iso_ms_pub);
    let now_ms = time::OffsetDateTime::now_utc().unix_timestamp() * 1000;
    let blocked_now = resolve_blocked_areas(
        tenant["subscriptionStatus"].as_str(),
        tenant["status"].as_str(),
        grace_ms,
        &config,
        now_ms,
    );
    let plan_blocking = slice.blocking.as_ref().map(|b| {
        let mut view = json!({
            "mode": b.mode,
            "blockedAreas": b.blocked_areas,
        });
        if let Some(days) = b.pos_grace_orders {
            view["posGraceOrders"] = json!(days);
        }
        view
    });
    let mut effective = json!({
        "mode": config.mode,
        "blockedAreas": config.blocked_areas,
    });
    if let Some(days) = config.pos_grace_orders {
        effective["posGraceOrders"] = json!(days);
    }
    Ok(Json(json!({
        "tenantId": id,
        "override": override_row,
        "planBlocking": plan_blocking,
        "effective": effective,
        "blockedAreasNow": blocked_now,
    })))
}

fn iso_ms_pub(text: &str) -> i64 {
    let parts: Vec<&str> = text.split(['-', 'T', ':', '.', 'Z']).collect();
    if parts.len() < 7 {
        return 0;
    }
    let p = |i: usize| {
        parts
            .get(i)
            .and_then(|s| s.parse::<i64>().ok())
            .unwrap_or(0)
    };
    let (y, m, d) = (p(0), p(1), p(2));
    let y_adj = if m <= 2 { y - 1 } else { y };
    let era = if y_adj >= 0 { y_adj } else { y_adj - 399 } / 400;
    let yoe = y_adj - era * 400;
    let mp = (m + 9) % 12;
    let doy = (153 * mp + 2) / 5 + d - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    let days = era * 146_097 + doe - 719_468;
    (((days * 24 + p(3)) * 60 + p(4)) * 60 + p(5)) * 1000 + p(6)
}

/// GET /api/tenants/{id}/purchases
pub async fn list_purchases(
    State(state): State<PlatformState>,
    ctx: Option<Extension<OperatorContext>>,
    Path(id): Path<String>,
    Query(q): Query<PricingQuery>,
) -> HandlerResult {
    let op = require_read(&ctx)?;
    // Node order: tenant 404 before status 400 — validation
    // happens inside the read after the tenant probe; here the
    // status check runs only when the tenant exists (repo
    // returns None first), so validate after.
    let status_raw = q.status.clone();
    let tenant_id = id.clone();
    let status = match status_raw.as_deref() {
        None | Some("") => None,
        Some(s) => {
            let up = s.to_uppercase();
            if ["PENDING", "PAID", "APPLIED", "CANCELLED"].contains(&up.as_str()) {
                Some(up)
            } else {
                // Defer: unknown tenant must 404 first.
                Some(format!("__invalid__{up}"))
            }
        }
    };
    let invalid = status
        .as_deref()
        .is_some_and(|s| s.starts_with("__invalid__"));
    let query_status = if invalid { None } else { status.clone() };
    let out = state
        .read(&op, "pricing.purchases", |conn| {
            Box::pin(async move {
                repo::list_purchases(conn, &tenant_id, query_status.as_deref()).await
            })
        })
        .await?;
    match out {
        None => Err(ApiError::not_found("Tenant")),
        Some(_) if invalid => Err(bad("Unknown purchase status")),
        Some(rows) => Ok(Json(Value::Array(rows))),
    }
}

async fn rate_card_one(
    state: PlatformState,
    ctx: Option<Extension<OperatorContext>>,
    mode: &'static str,
) -> HandlerResult {
    let op = require_read(&ctx)?;
    let cards = state
        .read(&op, "pricing.rate-cards", |conn| {
            Box::pin(async move { repo::rate_cards(conn, mode).await })
        })
        .await?;
    Ok(Json(cards.into_iter().next().unwrap_or(Value::Null)))
}

/// GET /api/pricing/rate-cards/latest
pub async fn rate_card_latest(
    State(state): State<PlatformState>,
    ctx: Option<Extension<OperatorContext>>,
) -> HandlerResult {
    rate_card_one(state, ctx, "latest").await
}

/// GET /api/pricing/rate-cards/effective
pub async fn rate_card_effective(
    State(state): State<PlatformState>,
    ctx: Option<Extension<OperatorContext>>,
) -> HandlerResult {
    rate_card_one(state, ctx, "effective").await
}

/// GET /api/pricing/rate-cards (history)
pub async fn rate_card_history(
    State(state): State<PlatformState>,
    ctx: Option<Extension<OperatorContext>>,
) -> HandlerResult {
    let op = require_read(&ctx)?;
    let cards = state
        .read(&op, "pricing.rate-cards", |conn| {
            Box::pin(async move { repo::rate_cards(conn, "history").await })
        })
        .await?;
    Ok(Json(Value::Array(cards)))
}

/// POST /api/pricing/rate-cards/{id}/publish (SUPERADMIN)
pub async fn rate_card_publish(
    State(state): State<PlatformState>,
    ctx: Option<Extension<OperatorContext>>,
    Path(id): Path<String>,
) -> HandlerResult {
    let op = require_roles(&ctx, &SUPERADMIN_ONLY)?;
    let actor_id = op.id.clone();
    let out = state
        .write(&op, "pricing.rate_card.publish", |conn| {
            Box::pin(async move { repo::publish_rate_card(conn, &id, &actor_id).await })
        })
        .await?;
    Ok(Json(out))
}

/// POST /api/pricing/rate-cards/activate-due (SUPERADMIN)
pub async fn rate_card_activate_due(
    State(state): State<PlatformState>,
    ctx: Option<Extension<OperatorContext>>,
) -> HandlerResult {
    let op = require_roles(&ctx, &SUPERADMIN_ONLY)?;
    let out = state
        .write(&op, "pricing.rate_card.activate_due", |conn| {
            Box::pin(async move { repo::activate_due_rate_cards(conn).await })
        })
        .await?;
    Ok(Json(Value::Array(out)))
}

/// GET /api/pricing/commercial-config/effective
pub async fn commercial_effective(
    State(state): State<PlatformState>,
    ctx: Option<Extension<OperatorContext>>,
) -> HandlerResult {
    let op = require_read(&ctx)?;
    let rows = state
        .read(&op, "pricing.commercial-config", |conn| {
            Box::pin(async move { repo::commercial_configs(conn, "effective", None).await })
        })
        .await?;
    match rows.into_iter().next() {
        Some(row) => Ok(Json(row)),
        // Node throws a plain Error (500) here.
        None => Err(ApiError(HttpError::new(
            500,
            "No ACTIVE commercial config — set margin and buffer before pricing",
        ))),
    }
}

/// GET /api/pricing/commercial-config/{version}
pub async fn commercial_by_version(
    State(state): State<PlatformState>,
    ctx: Option<Extension<OperatorContext>>,
    Path(version): Path<String>,
) -> HandlerResult {
    let op = require_read(&ctx)?;
    let parsed: i64 = version.parse().unwrap_or(-1);
    let rows = state
        .read(&op, "pricing.commercial-config", |conn| {
            Box::pin(async move { repo::commercial_configs(conn, "version", Some(parsed)).await })
        })
        .await?;
    match rows.into_iter().next() {
        Some(row) => Ok(Json(row)),
        None => Err(ApiError(HttpError::not_found(format!(
            "Commercial config v{version} not found"
        )))),
    }
}

/// GET /api/pricing/commercial-config (history)
pub async fn commercial_history(
    State(state): State<PlatformState>,
    ctx: Option<Extension<OperatorContext>>,
) -> HandlerResult {
    let op = require_read(&ctx)?;
    let rows = state
        .read(&op, "pricing.commercial-config", |conn| {
            Box::pin(async move { repo::commercial_configs(conn, "history", None).await })
        })
        .await?;
    Ok(Json(Value::Array(rows)))
}

/// GET /api/pricing/commercial-config/frozen/plan-versions
pub async fn commercial_frozen(
    State(state): State<PlatformState>,
    ctx: Option<Extension<OperatorContext>>,
) -> HandlerResult {
    let op = require_read(&ctx)?;
    let out = state
        .read(&op, "pricing.commercial-config.frozen", |conn| {
            Box::pin(async move { repo::frozen_plan_versions(conn).await })
        })
        .await?;
    Ok(Json(out))
}

async fn commercial_transition(
    state: PlatformState,
    ctx: Option<Extension<OperatorContext>>,
    id: String,
    action: &'static str,
) -> HandlerResult {
    let op = require_roles(&ctx, &SUPERADMIN_ONLY)?;
    let out = state
        .write(&op, "pricing.commercial-config.transition", |conn| {
            Box::pin(async move { repo::transition_commercial_config(conn, &id, action).await })
        })
        .await?;
    Ok(Json(out))
}

/// POST /api/pricing/commercial-config/{id}/cancel
pub async fn commercial_cancel(
    State(state): State<PlatformState>,
    ctx: Option<Extension<OperatorContext>>,
    Path(id): Path<String>,
) -> HandlerResult {
    commercial_transition(state, ctx, id, "cancel").await
}

/// POST /api/pricing/commercial-config/{id}/reject
pub async fn commercial_reject(
    State(state): State<PlatformState>,
    ctx: Option<Extension<OperatorContext>>,
    Path(id): Path<String>,
) -> HandlerResult {
    commercial_transition(state, ctx, id, "reject").await
}

/// READ_ROLES gate, then 501.
pub async fn read_np(ctx: Option<Extension<OperatorContext>>) -> HandlerResult {
    require_roles(&ctx, &READ_ROLES)?;
    Err(ApiError::not_ported("This pricing operation"))
}

/// WRITE_ROLES gate, then 501.
pub async fn write_np(ctx: Option<Extension<OperatorContext>>) -> HandlerResult {
    require_roles(&ctx, &WRITE_ROLES)?;
    Err(ApiError::not_ported("This pricing operation"))
}

/// SUPERADMIN-only gate, then 501.
pub async fn super_np(ctx: Option<Extension<OperatorContext>>) -> HandlerResult {
    require_roles(&ctx, &SUPERADMIN_ONLY)?;
    Err(ApiError::not_ported("This pricing operation"))
}
