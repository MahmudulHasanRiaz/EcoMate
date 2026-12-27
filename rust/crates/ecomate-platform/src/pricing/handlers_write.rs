//! Pricing write/read handlers (wave 28 lane 2): the 29 former
//! 501 mounts. Role gates preserved from Node: READ_ROLES for
//! preview/basket read/margin (incl. what-if/floor-check),
//! WRITE_ROLES for add-on/attach/override/purchase writes,
//! SUPERADMIN_ONLY for basket writes, commercial-config and
//! rate-card create. Audit via PlatformState read/write.

use std::collections::HashMap;

use axum::Json;
use axum::extract::{Extension, Path, Query, State};
use axum::http::{StatusCode, header};
use axum::response::{IntoResponse, Response};
use serde_json::{Value, json};

use super::{basket, repo_commercial, repo_margin, repo_write};
use crate::audit::record::AuditEvent;
use crate::error::{ApiError, HandlerResult};
use crate::operator::{OperatorContext, SUPERADMIN_ONLY, WRITE_ROLES, require_read, require_roles};
use crate::state::PlatformState;

fn body_or_empty(body: Option<Json<Value>>) -> Value {
    body.map(|Json(v)| v).unwrap_or_else(|| json!({}))
}

/// POST /api/add-ons
pub async fn create_add_on(
    State(state): State<PlatformState>,
    ctx: Option<Extension<OperatorContext>>,
    Json(body): Json<Value>,
) -> HandlerResult {
    let op = require_roles(&ctx, &WRITE_ROLES)?;
    let out = state
        .write(&op, "pricing.add-on.create", |conn| {
            Box::pin(async move { repo_write::create_add_on(conn, &body).await })
        })
        .await?;
    Ok(Json(out))
}

/// PATCH /api/add-ons/{id}
pub async fn update_add_on(
    State(state): State<PlatformState>,
    ctx: Option<Extension<OperatorContext>>,
    Path(id): Path<String>,
    Json(body): Json<Value>,
) -> HandlerResult {
    let op = require_roles(&ctx, &WRITE_ROLES)?;
    let out = state
        .write_audited(
            &op,
            "pricing.add-on.update",
            AuditEvent::entity("AddOn", id.clone()),
            |conn| Box::pin(async move { repo_write::update_add_on(conn, &id, &body).await }),
        )
        .await?;
    Ok(Json(out))
}

/// POST /api/add-ons/{id}/archive
pub async fn archive_add_on(
    State(state): State<PlatformState>,
    ctx: Option<Extension<OperatorContext>>,
    Path(id): Path<String>,
    body: Option<Json<Value>>,
) -> HandlerResult {
    let op = require_roles(&ctx, &WRITE_ROLES)?;
    let _ = body_or_empty(body);
    let out = state
        .write_audited(
            &op,
            "pricing.add-on.archive",
            AuditEvent::entity("AddOn", id.clone()),
            |conn| Box::pin(async move { repo_write::archive_add_on(conn, &id).await }),
        )
        .await?;
    Ok(Json(out))
}

/// POST /api/add-ons/from-feature
pub async fn add_on_from_feature(
    State(state): State<PlatformState>,
    ctx: Option<Extension<OperatorContext>>,
    Json(body): Json<Value>,
) -> HandlerResult {
    let op = require_roles(&ctx, &WRITE_ROLES)?;
    let out = state
        .write(&op, "pricing.add-on.from-feature", |conn| {
            Box::pin(async move { repo_write::add_on_from_feature(conn, &body).await })
        })
        .await?;
    Ok(Json(out))
}

/// GET /api/plans/{id}/versions/{versionId}/pricing-preview
pub async fn pricing_preview(
    State(state): State<PlatformState>,
    ctx: Option<Extension<OperatorContext>>,
    Path((plan_id, version_id)): Path<(String, String)>,
    Query(q): Query<HashMap<String, String>>,
) -> HandlerResult {
    let op = require_read(&ctx)?;
    // Node ParseUUIDPipe on both ids.
    for id in [&plan_id, &version_id] {
        if uuid::Uuid::parse_str(id).is_err() {
            return Err(ApiError(ecomate_core::error::HttpError::bad_request(
                "Validation failed (uuid is expected)",
            )));
        }
    }
    // Node: orders = Number(query.orders); non-integer/negative
    // is a 400, absent defaults to 0.
    let orders = match q.get("orders") {
        None => 0,
        Some(raw) => match raw.parse::<i64>() {
            Ok(n) if n >= 0 => n,
            _ => {
                return Err(ApiError(ecomate_core::error::HttpError::bad_request(
                    "orders must be a non-negative integer",
                )));
            }
        },
    };
    let tenant_id = q.get("tenantId").filter(|v| !v.is_empty()).cloned();
    let out = state
        .read(&op, "pricing.preview", |conn| {
            Box::pin(async move {
                repo_write::pricing_preview(
                    conn,
                    &plan_id,
                    &version_id,
                    tenant_id.as_deref(),
                    orders,
                )
                .await
            })
        })
        .await?;
    Ok(Json(out))
}

/// GET /api/pricing/basket
pub async fn get_basket(
    State(state): State<PlatformState>,
    ctx: Option<Extension<OperatorContext>>,
) -> HandlerResult {
    let op = require_read(&ctx)?;
    let out = state
        .read(&op, "pricing.basket", |conn| {
            Box::pin(async move { basket::overview(conn).await })
        })
        .await?;
    Ok(Json(out))
}

/// POST /api/pricing/basket/fetch — provider APIs outside tx,
/// each success recorded in its own write tx.
pub async fn fetch_basket(
    State(state): State<PlatformState>,
    ctx: Option<Extension<OperatorContext>>,
    body: Option<Json<Value>>,
) -> HandlerResult {
    let op = require_roles(&ctx, &SUPERADMIN_ONLY)?;
    let body = body_or_empty(body);
    let out = basket::fetch_from_apis(&state, &op, &body).await?;
    Ok(Json(out))
}

/// POST /api/pricing/basket/record
pub async fn record_basket(
    State(state): State<PlatformState>,
    ctx: Option<Extension<OperatorContext>>,
    Json(body): Json<Value>,
) -> HandlerResult {
    let op = require_roles(&ctx, &SUPERADMIN_ONLY)?;
    let input = basket::validate_record(&body)?;
    let actor_id = op.id.clone();
    let out = state
        .write(&op, "pricing.basket.record", |conn| {
            Box::pin(async move { basket::record_price(conn, &actor_id, &input).await })
        })
        .await?;
    Ok(Json(out))
}

/// POST /api/pricing/basket/remind — no body (Node).
pub async fn remind_basket(
    State(state): State<PlatformState>,
    ctx: Option<Extension<OperatorContext>>,
    body: Option<Json<Value>>,
) -> HandlerResult {
    let op = require_roles(&ctx, &SUPERADMIN_ONLY)?;
    let _ = body_or_empty(body);
    let out = basket::send_stale_reminders(&state, &op).await?;
    Ok(Json(out))
}

/// POST /api/pricing/commercial-config
pub async fn propose_config(
    State(state): State<PlatformState>,
    ctx: Option<Extension<OperatorContext>>,
    Json(body): Json<Value>,
) -> HandlerResult {
    let op = require_roles(&ctx, &SUPERADMIN_ONLY)?;
    let actor_id = op.id.clone();
    let out = state
        .write(&op, "pricing.commercial-config.propose", |conn| {
            Box::pin(async move { repo_commercial::propose_config(conn, &actor_id, &body).await })
        })
        .await?;
    Ok(Json(out))
}

/// POST /api/pricing/commercial-config/{id}/activate
pub async fn activate_config(
    State(state): State<PlatformState>,
    ctx: Option<Extension<OperatorContext>>,
    Path(id): Path<String>,
    body: Option<Json<Value>>,
) -> HandlerResult {
    let op = require_roles(&ctx, &SUPERADMIN_ONLY)?;
    let _ = body_or_empty(body);
    let out = state
        .write(&op, "pricing.commercial-config.activate", |conn| {
            Box::pin(async move { repo_commercial::activate_config(conn, &id).await })
        })
        .await?;
    Ok(Json(out))
}

/// POST /api/pricing/commercial-config/{id}/approve
pub async fn approve_config(
    State(state): State<PlatformState>,
    ctx: Option<Extension<OperatorContext>>,
    Path(id): Path<String>,
    body: Option<Json<Value>>,
) -> HandlerResult {
    let op = require_roles(&ctx, &SUPERADMIN_ONLY)?;
    let _ = body_or_empty(body);
    let actor_id = op.id.clone();
    let out = state
        .write(&op, "pricing.commercial-config.approve", |conn| {
            Box::pin(async move { repo_commercial::approve_config(conn, &id, &actor_id).await })
        })
        .await?;
    Ok(Json(out))
}

/// POST /api/pricing/commercial-config/{id}/preview
pub async fn preview_config(
    State(state): State<PlatformState>,
    ctx: Option<Extension<OperatorContext>>,
    Path(id): Path<String>,
    body: Option<Json<Value>>,
) -> HandlerResult {
    let op = require_roles(&ctx, &SUPERADMIN_ONLY)?;
    let _ = body_or_empty(body);
    let out = state
        .read(&op, "pricing.commercial-config.preview", |conn| {
            Box::pin(async move { repo_commercial::preview_config(conn, &id).await })
        })
        .await?;
    Ok(Json(out))
}

/// ?days= window (default 30, clamp 1..=365).
fn margin_days(q: &HashMap<String, String>) -> i64 {
    q.get("days")
        .and_then(|v| v.trim().parse::<i64>().ok())
        .unwrap_or(30)
        .clamp(1, 365)
}

/// GET /api/pricing/margin/dashboard?days=
pub async fn margin_dashboard(
    State(state): State<PlatformState>,
    ctx: Option<Extension<OperatorContext>>,
    Query(q): Query<HashMap<String, String>>,
) -> HandlerResult {
    let op = require_read(&ctx)?;
    let days = margin_days(&q);
    let out = state
        .read(&op, "pricing.margin.dashboard", |conn| {
            Box::pin(async move { repo_margin::margin_dashboard(conn, days).await })
        })
        .await?;
    Ok(Json(out))
}

/// GET /api/pricing/margin/export (CSV)
pub async fn margin_export(
    State(state): State<PlatformState>,
    ctx: Option<Extension<OperatorContext>>,
    Query(q): Query<HashMap<String, String>>,
) -> Result<Response, ApiError> {
    let days = margin_days(&q);
    let op = require_read(&ctx)?;
    let csv = state
        .read(&op, "pricing.margin.export", |conn| {
            Box::pin(async move { repo_margin::margin_export_csv(conn, days).await })
        })
        .await?;
    let stamp: String = crate::rowjson::wall_now()
        .chars()
        .filter(|c| c.is_ascii_digit())
        .collect();
    let filename = format!("margin-export-{}.csv", &stamp[..14.min(stamp.len())]);
    Ok((
        StatusCode::OK,
        [
            (header::CONTENT_TYPE, "text/csv; charset=utf-8".to_string()),
            (
                header::CONTENT_DISPOSITION,
                format!("attachment; filename=\"{filename}\""),
            ),
        ],
        csv,
    )
        .into_response())
}

/// POST /api/pricing/margin/floor-check (READ_ROLES in Node)
pub async fn margin_floor_check(
    State(state): State<PlatformState>,
    ctx: Option<Extension<OperatorContext>>,
    Json(body): Json<Value>,
) -> HandlerResult {
    let op = require_read(&ctx)?;
    let out = state
        .read(&op, "pricing.margin.floor-check", |conn| {
            Box::pin(async move { repo_margin::margin_floor_check(conn, &body).await })
        })
        .await?;
    Ok(Json(out))
}

/// GET /api/pricing/margin/tenants/{id}
pub async fn margin_tenant(
    State(state): State<PlatformState>,
    ctx: Option<Extension<OperatorContext>>,
    Path(id): Path<String>,
) -> HandlerResult {
    let op = require_read(&ctx)?;
    let out = state
        .read(&op, "pricing.margin.tenant", |conn| {
            Box::pin(async move { repo_margin::margin_tenant(conn, &id).await })
        })
        .await?;
    Ok(Json(out))
}

/// POST /api/pricing/margin/what-if (READ_ROLES in Node)
pub async fn margin_what_if(
    State(state): State<PlatformState>,
    ctx: Option<Extension<OperatorContext>>,
    Query(q): Query<HashMap<String, String>>,
    Json(body): Json<Value>,
) -> HandlerResult {
    let op = require_read(&ctx)?;
    let days = margin_days(&q);
    let out = state
        .read(&op, "pricing.margin.what-if", |conn| {
            Box::pin(async move { repo_margin::margin_what_if(conn, &body, days).await })
        })
        .await?;
    Ok(Json(out))
}

/// POST /api/pricing/rate-cards
pub async fn create_rate_card(
    State(state): State<PlatformState>,
    ctx: Option<Extension<OperatorContext>>,
    Json(body): Json<Value>,
) -> HandlerResult {
    let op = require_roles(&ctx, &SUPERADMIN_ONLY)?;
    let actor_id = op.id.clone();
    let out = state
        .write(&op, "pricing.rate-card.create", |conn| {
            Box::pin(async move { repo_commercial::create_rate_card(conn, &actor_id, &body).await })
        })
        .await?;
    Ok(Json(out))
}

/// DELETE /api/tenants/{id}/add-ons/{addOnId}
pub async fn detach_add_on(
    State(state): State<PlatformState>,
    ctx: Option<Extension<OperatorContext>>,
    Path((id, add_on_id)): Path<(String, String)>,
) -> HandlerResult {
    let op = require_roles(&ctx, &WRITE_ROLES)?;
    let out = state
        .write_audited(
            &op,
            "pricing.tenant.add-on.detach",
            AuditEvent::tenant(id.clone(), "AddOn", add_on_id.clone()),
            |conn| Box::pin(async move { repo_write::detach_add_on(conn, &id, &add_on_id).await }),
        )
        .await?;
    Ok(Json(out))
}

/// POST /api/tenants/{id}/add-ons/{addOnId}/attach
pub async fn attach_add_on(
    State(state): State<PlatformState>,
    ctx: Option<Extension<OperatorContext>>,
    Path((id, add_on_id)): Path<(String, String)>,
    body: Option<Json<Value>>,
) -> HandlerResult {
    let op = require_roles(&ctx, &WRITE_ROLES)?;
    let body = body_or_empty(body);
    let out = state
        .write_audited(
            &op,
            "pricing.tenant.add-on.attach",
            AuditEvent::tenant(id.clone(), "AddOn", add_on_id.clone()),
            |conn| {
                Box::pin(
                    async move { repo_write::attach_add_on(conn, &id, &add_on_id, &body).await },
                )
            },
        )
        .await?;
    Ok(Json(out))
}

/// POST /api/tenants/{id}/add-ons/{addOnId}/confirm
pub async fn confirm_add_on(
    State(state): State<PlatformState>,
    ctx: Option<Extension<OperatorContext>>,
    Path((id, add_on_id)): Path<(String, String)>,
    body: Option<Json<Value>>,
) -> HandlerResult {
    let op = require_roles(&ctx, &WRITE_ROLES)?;
    let _ = body_or_empty(body);
    let out = state
        .write_audited(
            &op,
            "pricing.tenant.add-on.confirm",
            AuditEvent::tenant(id.clone(), "AddOn", add_on_id.clone()),
            |conn| Box::pin(async move { repo_write::confirm_add_on(conn, &id, &add_on_id).await }),
        )
        .await?;
    Ok(Json(out))
}

/// PATCH /api/tenants/{id}/add-ons/{addOnId}/pricing
pub async fn patch_attached_pricing(
    State(state): State<PlatformState>,
    ctx: Option<Extension<OperatorContext>>,
    Path((id, add_on_id)): Path<(String, String)>,
    Json(body): Json<Value>,
) -> HandlerResult {
    let op = require_roles(&ctx, &WRITE_ROLES)?;
    let out = state
        .write_audited(
            &op,
            "pricing.tenant.add-on.pricing",
            AuditEvent::tenant(id.clone(), "AddOn", add_on_id.clone()),
            |conn| {
                Box::pin(async move {
                    repo_write::patch_attached_pricing(conn, &id, &add_on_id, &body).await
                })
            },
        )
        .await?;
    Ok(Json(out))
}

/// DELETE /api/tenants/{id}/blocking-override
pub async fn delete_blocking_override(
    State(state): State<PlatformState>,
    ctx: Option<Extension<OperatorContext>>,
    Path(id): Path<String>,
) -> HandlerResult {
    let op = require_roles(&ctx, &WRITE_ROLES)?;
    let out = state
        .write(&op, "pricing.blocking.delete", |conn| {
            Box::pin(async move { repo_write::delete_blocking_override(conn, &id).await })
        })
        .await?;
    Ok(Json(out))
}

/// PUT /api/tenants/{id}/blocking-override
pub async fn put_blocking_override(
    State(state): State<PlatformState>,
    ctx: Option<Extension<OperatorContext>>,
    Path(id): Path<String>,
    Json(body): Json<Value>,
) -> HandlerResult {
    let op = require_roles(&ctx, &WRITE_ROLES)?;
    let actor_id = op.id.clone();
    let out = state
        .write(&op, "pricing.blocking.put", |conn| {
            Box::pin(
                async move { repo_write::put_blocking_override(conn, &id, &actor_id, &body).await },
            )
        })
        .await?;
    Ok(Json(out))
}

/// POST /api/tenants/{id}/pricing-overrides
pub async fn put_pricing_override(
    State(state): State<PlatformState>,
    ctx: Option<Extension<OperatorContext>>,
    Path(id): Path<String>,
    Json(body): Json<Value>,
) -> HandlerResult {
    let op = require_roles(&ctx, &WRITE_ROLES)?;
    let actor_id = op.id.clone();
    let out = state
        .write(&op, "pricing.overrides.put", |conn| {
            Box::pin(
                async move { repo_write::put_pricing_override(conn, &id, &actor_id, &body).await },
            )
        })
        .await?;
    Ok(Json(out))
}

/// DELETE /api/tenants/{id}/pricing-overrides/{key}
pub async fn delete_pricing_override(
    State(state): State<PlatformState>,
    ctx: Option<Extension<OperatorContext>>,
    Path((id, key)): Path<(String, String)>,
) -> HandlerResult {
    let op = require_roles(&ctx, &WRITE_ROLES)?;
    let out = state
        .write(&op, "pricing.overrides.delete", |conn| {
            Box::pin(async move { repo_write::delete_pricing_override(conn, &id, &key).await })
        })
        .await?;
    Ok(Json(out))
}

/// POST /api/tenants/{id}/purchases
pub async fn create_purchase(
    State(state): State<PlatformState>,
    ctx: Option<Extension<OperatorContext>>,
    Path(id): Path<String>,
    Json(body): Json<Value>,
) -> HandlerResult {
    let op = require_roles(&ctx, &WRITE_ROLES)?;
    let actor_id = op.id.clone();
    let out = state
        .write(&op, "pricing.purchase.create", |conn| {
            Box::pin(async move { repo_write::create_purchase(conn, &id, &actor_id, &body).await })
        })
        .await?;
    Ok(Json(out))
}

/// POST /api/tenants/{id}/purchases/{purchaseId}/cancel
pub async fn cancel_purchase(
    State(state): State<PlatformState>,
    ctx: Option<Extension<OperatorContext>>,
    Path((id, purchase_id)): Path<(String, String)>,
    body: Option<Json<Value>>,
) -> HandlerResult {
    let op = require_roles(&ctx, &WRITE_ROLES)?;
    let _ = body_or_empty(body);
    let out = state
        .write(&op, "pricing.purchase.cancel", |conn| {
            Box::pin(async move { repo_write::cancel_purchase(conn, &id, &purchase_id).await })
        })
        .await?;
    Ok(Json(out))
}
