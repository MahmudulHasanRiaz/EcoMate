//! Thin RTN handlers (Node rtn.controller.ts / rtn.service.ts).
//! Reads + create/finalize closures implemented (closure.rs).
//! Post-commit WS status events + analytics/product cache
//! invalidation are resilient/log-only in Node and not
//! reproduced — named gap, logged on each mutation.
use super::closure;
use super::dto::*;
use super::repo;
use crate::guard::AuthUser;
use crate::tenant_middleware::TenantContext;
use axum::Json;
use axum::extract::{Extension, Path, State};
use ecomate_core::error::HttpError;
use ecomate_db::{AccessMode, DbPool, TxOptions, with_tenant};
use serde_json::{Value, json};
use std::sync::Arc;
use uuid::Uuid;

#[derive(Clone)]
pub struct RtnState {
    pub db: Arc<DbPool>,
}

fn tenant(ctx: &Option<Extension<TenantContext>>) -> Result<Uuid, ApiError> {
    ctx.as_ref()
        .and_then(|Extension(c)| c.tenant_id.parse().ok())
        .ok_or_else(|| ApiError(HttpError::forbidden("Tenant context required")))
}
fn ro() -> TxOptions {
    TxOptions {
        access_mode: AccessMode::ReadOnly,
        ..Default::default()
    }
}
fn gs<'a>(v: &'a Value, k: &str) -> Option<&'a str> {
    v.get(k).and_then(Value::as_str)
}

pub async fn find_for_original(
    State(s): State<RtnState>,
    ctx: Option<Extension<TenantContext>>,
    Path(p1): Path<String>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    let row = with_tenant(&s.db, t, ro(), |conn| {
        Box::pin(async move { repo::preview_open(conn, t, &p1).await })
    })
    .await?;
    Ok(Json(row.unwrap_or(Value::Null)))
}

pub async fn find_all_for_original(
    State(s): State<RtnState>,
    ctx: Option<Extension<TenantContext>>,
    Path(p1): Path<String>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    let rows = with_tenant(&s.db, t, ro(), |conn| {
        Box::pin(async move { repo::preview_all(conn, t, &p1).await })
    })
    .await?;
    Ok(Json(Value::Array(rows)))
}

pub async fn find_by_id(
    State(s): State<RtnState>,
    ctx: Option<Extension<TenantContext>>,
    Path(p1): Path<String>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    let row = with_tenant(&s.db, t, ro(), |conn| {
        Box::pin(async move { repo::find_by_id(conn, t, &p1).await })
    })
    .await?;
    match row {
        Some(v) if v.get("trashedAt").is_none_or(Value::is_null) => Ok(Json(v)),
        _ => Err(ApiError::not_found("Return order not found")),
    }
}

pub async fn create_from_partial(
    State(s): State<RtnState>,
    ctx: Option<Extension<TenantContext>>,
    user: Option<Extension<AuthUser>>,
    Path(p1): Path<String>,
    Json(body): Json<CreateReturnOrderBody>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    validate_create(&body)?;
    let actor_email = user
        .as_ref()
        .map(|Extension(u)| u.email.clone())
        .unwrap_or_default();
    let body = std::sync::Arc::new(body);
    let gate_body = body.clone();
    let gate_p1 = p1.clone();
    let original_display = with_tenant(&s.db, t, ro(), move |conn| {
        let body = gate_body.clone();
        Box::pin(async move {
            let original = repo::original_for_create(conn, t, &gate_p1).await?;
            let Some(original) =
                original.filter(|o| o.get("trashed").and_then(Value::as_bool) != Some(true))
            else {
                return Err(ApiError::not_found("Order not found"));
            };
            if gs(&original, "kind") == Some("RETURN") {
                return Err(ApiError::bad(
                    "A Return Order cannot be created from another Return Order.",
                ));
            }
            if let Some(existing) = repo::preview_open(conn, t, &gate_p1).await? {
                return Err(ApiError::conflict(format!(
                    "An open Return Order already exists for this order ({}). \
                     Resolve it first, then create another return.",
                    gs(&existing, "displayId").unwrap_or("")
                )));
            }
            let status = gs(&original, "statusName").unwrap_or("");
            if status != "Partial" {
                return Err(ApiError::bad(format!(
                    "Only a Partial order can be resolved into a Return Order. \
                     Current status: {status}."
                )));
            }
            let items: Vec<Value> = original
                .get("items")
                .and_then(Value::as_array)
                .cloned()
                .unwrap_or_default();
            let lines = body.items.clone().unwrap_or_default();
            for line in &lines {
                let lid = line.order_item_id.as_deref().unwrap_or("");
                let Some(item) = items.iter().find(|i| gs(i, "id") == Some(lid)) else {
                    return Err(ApiError::bad(
                        "Every returned item must belong to the original order.",
                    ));
                };
                let available = item.get("quantity").and_then(Value::as_i64).unwrap_or(0);
                if line.quantity.unwrap_or(0.0) > available as f64 {
                    return Err(ApiError::bad(format!(
                        "Return quantity cannot exceed the current order quantity \
                         for \"{}\" (available: {available}).",
                        gs(item, "productName").unwrap_or("item")
                    )));
                }
            }
            let original_display = gs(&original, "displayId").unwrap_or("").to_string();
            let adj_shipping = body.adjust_original_shipping_charge.unwrap_or_else(|| {
                gs(&original, "shippingCharge")
                    .and_then(|v| v.parse().ok())
                    .unwrap_or(0.0)
            });
            let adj_discount = body.adjust_original_discount.unwrap_or_else(|| {
                gs(&original, "discount")
                    .and_then(|v| v.parse().ok())
                    .unwrap_or(0.0)
            });
            let adj_type = body
                .adjust_original_discount_type
                .as_deref()
                .or_else(|| gs(&original, "discountType"))
                .unwrap_or("flat");
            if adj_shipping < 0.0 {
                return Err(ApiError::bad("Shipping charge cannot be negative."));
            }
            if adj_discount < 0.0 {
                return Err(ApiError::bad("Discount cannot be negative."));
            }
            let remaining_subtotal: f64 = items
                .iter()
                .map(|item| {
                    let returned = lines
                        .iter()
                        .find(|l| l.order_item_id.as_deref() == gs(item, "id"))
                        .and_then(|l| l.quantity)
                        .unwrap_or(0.0);
                    let remaining =
                        item.get("quantity").and_then(Value::as_i64).unwrap_or(0) as f64 - returned;
                    if remaining > 0.0 {
                        gs(item, "price")
                            .and_then(|v| v.parse::<f64>().ok())
                            .unwrap_or(0.0)
                            * remaining
                    } else {
                        0.0
                    }
                })
                .sum();
            if adj_type == "flat" && adj_discount > remaining_subtotal {
                return Err(ApiError::bad(format!(
                    "Discount ({adj_discount}) cannot exceed the remaining \
                     order amount ({remaining_subtotal:.2})."
                )));
            }
            Ok::<String, ApiError>(original_display)
        })
    })
    .await?;
    let input = closure::CreateInput {
        lines: body
            .items
            .clone()
            .unwrap_or_default()
            .iter()
            .map(|i| {
                (
                    i.order_item_id.clone().unwrap_or_default(),
                    i.quantity.unwrap_or(0.0) as i64,
                )
            })
            .collect(),
        reason: body.reason.clone(),
        adjust_shipping: body.adjust_original_shipping_charge,
        adjust_discount: body.adjust_original_discount,
        adjust_discount_type: body.adjust_original_discount_type.clone(),
        deliver_immediately: body.deliver_remaining_immediately != Some(false),
        actor_email,
    };
    let rtn_id = with_tenant(&s.db, t, TxOptions::default(), move |conn| {
        Box::pin(async move { closure::create_from_partial(conn, t, &p1, &input).await })
    })
    .await?;
    // Node post-commit: WS status_changed (RTN + original) +
    // analytics invalidation — resilient/log-only, not reproduced.
    tracing::warn!(
        rtn_id = %rtn_id,
        original = %original_display,
        "rtn create post-commit WS/analytics legs not reproduced"
    );
    let row = with_tenant(&s.db, t, ro(), move |conn| {
        Box::pin(async move { repo::find_by_id(conn, t, &rtn_id).await })
    })
    .await?;
    match row {
        Some(v) => Ok(Json(v)),
        None => Err(ApiError::not_found("Return order not found")),
    }
}

pub async fn finalize_dispatch_return(
    State(s): State<RtnState>,
    ctx: Option<Extension<TenantContext>>,
    user: Option<Extension<AuthUser>>,
    Path(p1): Path<String>,
) -> HandlerResult {
    // Node RTN controller passes no items (damage unreachable here).
    finalize_dispatch_return_items(s, ctx, user, p1, Vec::new()).await
}

/// Scanner DISPATCH_RETURN leg: Node
/// `finalizeDispatchReturn(dispatchId, actor, items)`.
pub(crate) async fn finalize_dispatch_return_items(
    s: RtnState,
    ctx: Option<Extension<TenantContext>>,
    user: Option<Extension<AuthUser>>,
    p1: String,
    damage_items: Vec<(String, Option<String>, i64)>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    let actor_email = user
        .as_ref()
        .map(|Extension(u)| u.email.clone())
        .unwrap_or_default();
    let gate = with_tenant(&s.db, t, ro(), |conn| {
        Box::pin(async move {
            let rows = repo::finalize_gate_rows(conn, t, &p1).await?;
            let Some(rows) = rows else {
                return Err(ApiError::not_found("Dispatch not found."));
            };
            let dispatch = rows.get("dispatch").cloned().unwrap_or(Value::Null);
            if dispatch.get("orderId").is_none_or(Value::is_null) {
                return Err(ApiError::bad(
                    "This dispatch is not assigned to an order yet — assign it \
                     before finalizing a return.",
                ));
            }
            let order = rows.get("order").cloned().unwrap_or(Value::Null);
            if order.is_null() || order.get("trashed").and_then(Value::as_bool) == Some(true) {
                return Err(ApiError::not_found("Order not found"));
            }
            if gs(&order, "kind") == Some("RETURN") {
                return Err(ApiError::bad(
                    "A Return Order dispatch cannot be finalized as a sale return.",
                ));
            }
            let rtn = rows.get("rtn").cloned().unwrap_or(Value::Null);
            let d_status = gs(&dispatch, "status").unwrap_or("");
            if !["RETURN_PENDING", "PARTIAL", "RETURNED"].contains(&d_status) {
                return Err(ApiError::bad(format!(
                    "This dispatch cannot be marked Returned from its current \
                     state ({d_status})."
                )));
            }
            let o_status = gs(&order, "statusName").unwrap_or("");
            if o_status == "Partial" {
                return Err(ApiError::bad(
                    "This Partial order has not been resolved into a Return Order yet.",
                ));
            }
            let rtn_pending = !rtn.is_null() && gs(&rtn, "statusName") == Some("Return Pending");
            let full_pending = o_status == "Return Pending";
            let partial_resolved = o_status == "Delivered" && rtn_pending;
            let full_heal = o_status == "Delivered"
                && rtn.is_null()
                && (d_status == "RETURN_PENDING" || d_status == "RETURNED");
            if !full_pending && !partial_resolved && !full_heal {
                if d_status == "RETURNED" {
                    // Idempotent already-settled no-op (Node exact).
                    return Ok(Gate::Done(json!({
                        "outcome": "already_returned",
                        "dispatch": {
                            "id": dispatch.get("id").cloned().unwrap_or(Value::Null),
                            "consignmentId": dispatch.get("consignmentId")
                                .cloned().unwrap_or(Value::Null),
                            "courier": dispatch.get("courier")
                                .cloned().unwrap_or(Value::Null),
                            "status": d_status,
                            "oldStatus": d_status,
                        },
                        "order": {
                            "id": order.get("id").cloned().unwrap_or(Value::Null),
                            "displayId": order.get("displayId")
                                .cloned().unwrap_or(Value::Null),
                            "status": o_status,
                        },
                        "rtn": if rtn.is_null() { Value::Null } else { json!({
                            "id": rtn.get("id").cloned().unwrap_or(Value::Null),
                            "displayId": rtn.get("displayId")
                                .cloned().unwrap_or(Value::Null),
                            "status": rtn.get("statusName")
                                .cloned().unwrap_or(Value::Null),
                            "itemCount": 0,
                        })},
                        "restoredItems": [],
                    })));
                }
                return Err(ApiError::bad(format!(
                    "This dispatch cannot be marked Returned from its current \
                     state ({d_status})."
                )));
            }
            Ok(Gate::Run(Box::new(closure::FinalizeInput {
                dispatch_id: gs(&dispatch, "id").unwrap_or("").to_string(),
                expected_dispatch_status: d_status.to_string(),
                order_id: gs(&order, "id").unwrap_or("").to_string(),
                order_status_name: o_status.to_string(),
                rtn: if rtn.is_null() {
                    None
                } else {
                    Some((
                        gs(&rtn, "id").unwrap_or("").to_string(),
                        gs(&rtn, "displayId").unwrap_or("").to_string(),
                    ))
                },
                partial_resolved,
                consignment_id: gs(&dispatch, "consignmentId").map(str::to_string),
                courier: gs(&dispatch, "courier").map(str::to_string),
                actor_email: String::new(), // filled by caller
                damage_items: Vec::new(),   // filled by caller
            })))
        })
    })
    .await?;
    let mut input = match gate {
        Gate::Done(value) => return Ok(Json(value)),
        Gate::Run(input) => input,
    };
    input.actor_email = actor_email;
    input.damage_items = damage_items;
    // Snapshot for the response shape (Node pre-tx reads).
    let dispatch_id = input.dispatch_id.clone();
    let old_status = input.expected_dispatch_status.clone();
    let order_id = input.order_id.clone();
    let rtn_pair = input.rtn.clone();
    let outcome = with_tenant(&s.db, t, TxOptions::default(), move |conn| {
        Box::pin(async move { closure::finalize(conn, t, &input).await })
    })
    .await?;
    // Courier/consignment/display fields for the response.
    let rows = with_tenant(&s.db, t, ro(), move |conn| {
        Box::pin(async move { repo::finalize_gate_rows(conn, t, &dispatch_id).await })
    })
    .await?
    .unwrap_or(Value::Null);
    let dispatch = rows.get("dispatch").cloned().unwrap_or(Value::Null);
    let order = rows.get("order").cloned().unwrap_or(Value::Null);
    let _ = order_id;
    match outcome {
        closure::FinalizeOutcome::Raced {
            dispatch_status,
            order_status,
        } => Ok(Json(json!({
            "outcome": "already_returned",
            "dispatch": {
                "id": dispatch.get("id").cloned().unwrap_or(Value::Null),
                "consignmentId": dispatch.get("consignmentId")
                    .cloned().unwrap_or(Value::Null),
                "courier": dispatch.get("courier").cloned().unwrap_or(Value::Null),
                "status": dispatch_status,
                "oldStatus": old_status,
            },
            "order": {
                "id": order.get("id").cloned().unwrap_or(Value::Null),
                "displayId": order.get("displayId").cloned().unwrap_or(Value::Null),
                "status": order_status,
            },
            "rtn": match &rtn_pair {
                Some((id, display_id)) => json!({
                    "id": id,
                    "displayId": display_id,
                    "status": rows.get("rtn")
                        .and_then(|r| r.get("statusName")).cloned()
                        .unwrap_or(Value::Null),
                    "itemCount": 0,
                }),
                None => Value::Null,
            },
            "restoredItems": [],
        }))),
        closure::FinalizeOutcome::Done {
            order_status,
            rtn_display_id,
            restored_items,
        } => {
            // Node post-commit: WS status_changed + analytics/product
            // cache invalidation — resilient/log-only, not reproduced.
            tracing::warn!(
                order_id = %order.get("id").and_then(|v| v.as_str()).unwrap_or(""),
                "rtn finalize post-commit WS/analytics/cache legs not reproduced"
            );
            Ok(Json(json!({
                "outcome": "returned",
                "dispatch": {
                    "id": dispatch.get("id").cloned().unwrap_or(Value::Null),
                    "consignmentId": dispatch.get("consignmentId")
                        .cloned().unwrap_or(Value::Null),
                    "courier": dispatch.get("courier")
                        .cloned().unwrap_or(Value::Null),
                    "status": "RETURNED",
                    "oldStatus": old_status,
                },
                "order": {
                    "id": order.get("id").cloned().unwrap_or(Value::Null),
                    "displayId": order.get("displayId")
                        .cloned().unwrap_or(Value::Null),
                    "status": order_status,
                },
                "rtn": match (&rtn_pair, &rtn_display_id) {
                    (Some((id, _)), Some(display_id)) => json!({
                        "id": id,
                        "displayId": display_id,
                        "status": "Returned",
                        "itemCount": 0,
                    }),
                    _ => Value::Null,
                },
                "restoredItems": restored_items,
            })))
        }
    }
}

enum Gate {
    Done(Value),
    Run(Box<closure::FinalizeInput>),
}
