//! Dispatch write handlers (wave 24 lane B). Node dispatch
//! controller/service: POST 201, PATCH/DELETE 200. Courier
//! tracking + stock leaves are named conditional seams;
//! analytics/WS/lifecycle/referral post-legs are warn-only gaps.

use std::str::FromStr;

use axum::Json;
use axum::extract::{Extension, Path, State};
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use ecomate_db::{TxOptions, with_tenant};
use rust_decimal::Decimal;
use serde_json::{Value, json};
use uuid::Uuid;

use super::dto::{ApiError, HandlerResult};
use super::handlers::DispatchState;
use super::{repo_status, repo_write};
use crate::guard::AuthUser;
use crate::tenant_middleware::TenantContext;

fn tenant(ctx: &Option<Extension<TenantContext>>) -> Result<Uuid, ApiError> {
    ctx.as_ref()
        .and_then(|Extension(c)| c.tenant_id.parse().ok())
        .ok_or_else(|| ApiError::bad("Tenant context required"))
}
fn created(v: Value) -> Response {
    (StatusCode::CREATED, Json(v)).into_response()
}
fn actor_email(user: &Option<Extension<AuthUser>>) -> Option<String> {
    user.as_ref()
        .map(|Extension(u)| u.email.clone())
        .filter(|e| !e.is_empty())
}

fn req_string(body: &Value, key: &str) -> Result<String, ApiError> {
    body.get(key)
        .and_then(Value::as_str)
        .map(str::to_string)
        .ok_or_else(|| ApiError::bad(format!("{key} must be a string")))
}
fn opt_string(body: &Value, key: &str) -> Result<Option<String>, ApiError> {
    match body.get(key) {
        None | Some(Value::Null) => Ok(None),
        Some(Value::String(s)) => Ok(Some(s.clone())),
        Some(_) => Err(ApiError::bad(format!("{key} must be a string"))),
    }
}

/// POST /api/dispatch (201).
pub async fn create(
    State(s): State<DispatchState>,
    ctx: Option<Extension<TenantContext>>,
    Json(body): Json<Value>,
) -> Result<Response, ApiError> {
    let t = tenant(&ctx)?;
    let order_id = req_string(&body, "orderId")?;
    let courier = req_string(&body, "courier")?;
    let consignment_id = opt_string(&body, "consignmentId")?
        .map(|v| v.trim().to_string())
        .filter(|v| !v.is_empty());
    let tracking_code = opt_string(&body, "trackingCode")?
        .map(|v| v.trim().to_string())
        .filter(|v| !v.is_empty());
    let product_mapping = match body.get("productMapping") {
        None | Some(Value::Null) => json!([]),
        Some(Value::Array(items)) => {
            for item in items {
                if item
                    .get("productVariantId")
                    .and_then(Value::as_str)
                    .is_none()
                {
                    return Err(ApiError::bad("productVariantId must be a string"));
                }
                let qty = item
                    .get("quantity")
                    .and_then(|q| q.as_number())
                    .and_then(|n| Decimal::from_str(&n.to_string()).ok());
                match qty {
                    Some(q) if q >= Decimal::ZERO => {}
                    _ => {
                        return Err(ApiError::bad("quantity must not be less than 0"));
                    }
                }
            }
            Value::Array(items.clone())
        }
        Some(_) => return Err(ApiError::bad("productMapping must be an array")),
    };
    let notes = opt_string(&body, "notes")?;
    let shipping_cost = match body.get("shippingCost") {
        None | Some(Value::Null) => None,
        Some(v) => {
            let d = v
                .as_number()
                .and_then(|n| Decimal::from_str(&n.to_string()).ok())
                .ok_or_else(|| ApiError::bad("shippingCost must be a finite number"))?;
            if d < Decimal::ZERO {
                return Err(ApiError::bad("shippingCost must not be less than 0"));
            }
            Some(d)
        }
    };
    let mut raw_dto = body.clone();
    if let Value::Object(map) = &mut raw_dto {
        match &consignment_id {
            Some(v) => {
                map.insert("consignmentId".into(), json!(v));
            }
            None => {
                map.remove("consignmentId");
            }
        }
        match &tracking_code {
            Some(v) => {
                map.insert("trackingCode".into(), json!(v));
            }
            None => {
                map.remove("trackingCode");
            }
        }
    }
    let input = repo_write::CreateInput {
        order_id,
        courier,
        consignment_id,
        tracking_code,
        product_mapping,
        notes,
        shipping_cost,
        raw_dto,
    };
    let out = with_tenant(&s.db, t, TxOptions::default(), |conn| {
        Box::pin(async move { repo_write::create(conn, t, &input).await })
    })
    .await?;
    tracing::warn!(
        "dispatch create post-legs seam (analytics invalidation + realtime publish) not wired in Rust"
    );
    Ok(created(out))
}

/// DELETE /api/dispatch/{id}.
pub async fn remove(
    State(s): State<DispatchState>,
    ctx: Option<Extension<TenantContext>>,
    Path(id): Path<String>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    let out = with_tenant(&s.db, t, TxOptions::default(), |conn| {
        Box::pin(async move { repo_write::remove(conn, t, &id).await })
    })
    .await?;
    Ok(Json(out))
}

/// POST /api/dispatch/{id}/assign (201).
pub async fn assign(
    State(s): State<DispatchState>,
    ctx: Option<Extension<TenantContext>>,
    user: Option<Extension<AuthUser>>,
    Path(id): Path<String>,
    Json(body): Json<Value>,
) -> Result<Response, ApiError> {
    let t = tenant(&ctx)?;
    let order_id = body
        .get("orderId")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_string();
    let performed_by = actor_email(&user);
    let out = with_tenant(&s.db, t, TxOptions::default(), |conn| {
        Box::pin(async move {
            repo_write::assign(conn, t, &id, &order_id, performed_by.as_deref()).await
        })
    })
    .await?;
    Ok(created(out))
}

/// POST /api/dispatch/{id}/confirm-panel-cancel (201).
pub async fn confirm_panel_cancel(
    State(s): State<DispatchState>,
    ctx: Option<Extension<TenantContext>>,
    user: Option<Extension<AuthUser>>,
    Path(id): Path<String>,
) -> Result<Response, ApiError> {
    let t = tenant(&ctx)?;
    let actor = user
        .as_ref()
        .map(|Extension(u)| {
            if !u.email.is_empty() {
                u.email.clone()
            } else {
                u.user_id.clone()
            }
        })
        .filter(|a| !a.is_empty())
        .unwrap_or_else(|| "staff".to_string());
    let out = with_tenant(&s.db, t, TxOptions::default(), |conn| {
        Box::pin(async move { repo_write::confirm_panel_cancel(conn, t, &id, &actor).await })
    })
    .await?;
    Ok(created(out))
}

/// PATCH /api/dispatch/{id}/status.
pub async fn update_status(
    State(s): State<DispatchState>,
    ctx: Option<Extension<TenantContext>>,
    user: Option<Extension<AuthUser>>,
    Path(id): Path<String>,
    Json(body): Json<Value>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    let status = body
        .get("status")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_string();
    let performed_by = body
        .get("performedBy")
        .and_then(Value::as_str)
        .map(str::to_string)
        .filter(|v| !v.is_empty())
        .or_else(|| actor_email(&user));
    let (out, synced) = with_tenant(&s.db, t, TxOptions::default(), |conn| {
        Box::pin(async move {
            repo_status::update_status(conn, t, &id, &status, performed_by.as_deref()).await
        })
    })
    .await?;
    if let Some(target) = synced {
        tracing::warn!(
            target,
            "dispatch status post-legs seam (lifecycle event, referral conversion, analytics/WS) not wired in Rust"
        );
    }
    Ok(Json(out))
}

/// POST /api/dispatch/cancel-preview (201).
pub async fn cancel_preview(
    State(s): State<DispatchState>,
    ctx: Option<Extension<TenantContext>>,
    Json(body): Json<Value>,
) -> Result<Response, ApiError> {
    let t = tenant(&ctx)?;
    let order_id = body
        .get("orderId")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_string();
    let out = with_tenant(
        &s.db,
        t,
        TxOptions {
            access_mode: ecomate_db::AccessMode::ReadOnly,
            ..Default::default()
        },
        |conn| Box::pin(async move { repo_status::cancel_preview(conn, t, &order_id).await }),
    )
    .await?;
    Ok(created(out))
}

/// POST /api/dispatch/sync-status (201): local guards first;
/// any actually-syncable dispatch hits the courier seam 501
/// before any write (Node summary-on-failure deviation noted).
pub async fn sync_status(
    State(s): State<DispatchState>,
    ctx: Option<Extension<TenantContext>>,
    Json(body): Json<Value>,
) -> Result<Response, ApiError> {
    let t = tenant(&ctx)?;
    let ids_raw = body
        .get("ids")
        .and_then(Value::as_array)
        .ok_or_else(|| ApiError::bad("ids must be an array"))?;
    if ids_raw.is_empty() {
        return Err(ApiError::bad("ids should not be empty"));
    }
    let mut ids: Vec<String> = Vec::new();
    for item in ids_raw {
        let Some(id) = item.as_str() else {
            return Err(ApiError::bad("each value in ids must be a string"));
        };
        if !id.is_empty() && !ids.iter().any(|x| x == id) {
            ids.push(id.to_string());
        }
    }
    if ids.is_empty() {
        return Err(ApiError::bad("No dispatch ids provided"));
    }
    let guards = with_tenant(
        &s.db,
        t,
        TxOptions {
            access_mode: ecomate_db::AccessMode::ReadOnly,
            ..Default::default()
        },
        |conn| {
            let ids = ids.clone();
            Box::pin(async move { repo_status::sync_guards(conn, t, &ids).await })
        },
    )
    .await?;
    let mut failed: Vec<Value> = Vec::new();
    let mut syncable = false;
    for (id, guard) in ids.iter().zip(guards.iter()) {
        match guard {
            None => failed.push(json!({ "id": id, "reason": "Dispatch not found" })),
            Some((courier, consignment)) => {
                if !["steadfast", "pathao", "redx", "carrybee"].contains(&courier.as_str()) {
                    failed.push(json!({
                        "id": id, "dispatchId": id,
                        "reason": format!("Unsupported courier: {courier}"),
                    }));
                } else if consignment.as_deref().is_none_or(str::is_empty) {
                    failed.push(json!({
                        "id": id, "dispatchId": id,
                        "reason": "Missing consignment id",
                    }));
                } else {
                    syncable = true;
                }
            }
        }
    }
    if syncable {
        return Err(ApiError::seam(
            "courier tracking (CourierTrackingService.getDispatchTracking + Steadfast return reconcile)",
        ));
    }
    Ok(created(json!({
        "total": ids.len(), "synced": [], "unchanged": [], "failed": failed,
    })))
}
