//! Orders-family write handlers (wave 2): status transition,
//! customers rest, coupons CRUD+usage, discounts CRUD/active/
//! applications/evaluate, addresses CRUD+default, checkout-leads.
//! Node messages exact where extracted (main 69d487c).

use std::sync::Arc;

use axum::Json;
use axum::extract::{Extension, Path, Query, State};
use axum::response::{IntoResponse, Response};
use ecomate_core::error::HttpError;
use ecomate_db::{TxOptions, with_tenant};
use ecomate_domain::orders::{can_transition, normalize_phone, phone_variants};
use rust_decimal::Decimal;
use serde_json::{Value, json};
use uuid::Uuid;

use super::handlers::{ApiErr, OrdersState, err_response_pub, tenant_uuid_pub};
use super::repo_write::{self as rw, Col};
use crate::tenant_middleware::TenantContext;

pub(super) fn parse_id(id: &str, entity: &str) -> Result<Uuid, HttpError> {
    id.parse::<Uuid>()
        .map_err(|_| HttpError::not_found(format!("{entity} not found")))
}

pub(super) fn ids_from(body: &Value) -> Vec<Uuid> {
    body.get("ids")
        .and_then(Value::as_array)
        .map(|a| {
            a.iter()
                .filter_map(Value::as_str)
                .filter_map(|s| s.parse::<Uuid>().ok())
                .collect()
        })
        .unwrap_or_default()
}

/// Run one tenant tx and render JSON or Node error shape.
pub(super) async fn run<F, Fut>(
    state: Arc<OrdersState>,
    ctx: &TenantContext,
    path: &str,
    f: F,
) -> Response
where
    F: FnOnce(Uuid) -> Fut,
    Fut: std::future::Future<Output = Result<Value, HttpError>>,
{
    let tid = match tenant_uuid_pub(ctx) {
        Ok(t) => t,
        Err(e) => return err_response_pub(&e, path),
    };
    let _ = &state;
    match f(tid).await {
        Ok(v) => Json(v).into_response(),
        Err(e) => err_response_pub(&e, path),
    }
}

/// PUT /api/orders/:id/status {statusId, note} — admin sends
/// statusId (legacy {status} name still accepted). Transition
/// gate on status names (domain ORDER_TRANSITIONS); cancel/return
/// releases reservations, Delivered deducts managed stock.
pub async fn update_order_status(
    State(state): State<Arc<OrdersState>>,
    Extension(ctx): Extension<Arc<TenantContext>>,
    Path(id): Path<String>,
    Json(body): Json<Value>,
) -> Response {
    let status_id = body
        .get("statusId")
        .and_then(Value::as_str)
        .filter(|v| !v.trim().is_empty())
        .map(str::to_string);
    let status_name = body
        .get("status")
        .and_then(Value::as_str)
        .filter(|v| !v.trim().is_empty())
        .map(str::to_string);
    let note = body.get("note").and_then(Value::as_str).map(str::to_string);
    if status_id.is_none() && status_name.is_none() {
        return err_response_pub(
            &HttpError::bad_request("statusId is required"),
            "/api/orders",
        );
    }
    run(state.clone(), &ctx, "/api/orders", |tid| async move {
        let id = parse_id(&id, "Order")?;
        with_tenant(&state.db, tid, TxOptions::default(), |conn| {
            Box::pin(async move {
                let (_from_id, from, _pay) = rw::order_status(conn, tid, id)
                    .await?
                    .ok_or_else(|| HttpError::not_found("Order not found"))?;
                let (to_id, to) = rw::resolve_order_status(
                    conn,
                    tid,
                    status_id.as_deref(),
                    status_name.as_deref(),
                )
                .await?
                .ok_or_else(|| HttpError::bad_request("Unknown order status".to_string()))?;
                if from != to && !can_transition(&from, &to) {
                    return Err(ApiErr(HttpError::bad_request(format!(
                        "Cannot transition order from {from} to {to}"
                    ))));
                }
                if from != to {
                    match to.as_str() {
                        "Cancelled" | "Returned" | "Damaged" => {
                            rw::release_reservations(conn, tid, id).await?;
                        }
                        "Delivered" => rw::deduct_stock(conn, tid, id).await?,
                        _ => {}
                    }
                }
                rw::apply_order_status(conn, tid, id, &to_id, &to, note.as_deref()).await
            })
        })
        .await
        .map_err(|ApiErr(e)| e)
    })
    .await
}

/// GET /api/customers/:id
pub async fn get_customer(
    State(state): State<Arc<OrdersState>>,
    Extension(ctx): Extension<Arc<TenantContext>>,
    Path(id): Path<String>,
) -> Response {
    run(state.clone(), &ctx, "/api/customers", |tid| async move {
        let id = parse_id(&id, "Customer")?;
        with_tenant(&state.db, tid, TxOptions::default(), |conn| {
            Box::pin(async move { rw::customer_row(conn, tid, id).await })
        })
        .await
        .map_err(|ApiErr(e)| e)?
        .ok_or_else(|| HttpError::not_found("Customer not found"))
    })
    .await
}

/// GET /api/customers/:id/addresses -> {shipping, billing}
pub async fn customer_addresses(
    State(state): State<Arc<OrdersState>>,
    Extension(ctx): Extension<Arc<TenantContext>>,
    Path(id): Path<String>,
) -> Response {
    run(state.clone(), &ctx, "/api/customers", |tid| async move {
        let id = parse_id(&id, "Customer")?;
        let rows = with_tenant(&state.db, tid, TxOptions::default(), |conn| {
            Box::pin(async move { rw::customer_addresses(conn, tid, id).await })
        })
        .await
        .map_err(|ApiErr(e)| e)?;
        let (shipping, billing): (Vec<_>, Vec<_>) = rows
            .into_iter()
            .partition(|a| a["type"].as_str() == Some("SHIPPING"));
        Ok(json!({ "shipping": shipping, "billing": billing }))
    })
    .await
}

/// GET /api/customers/order-summary?phone=
#[derive(Debug, serde::Deserialize)]
pub struct PhoneQuery {
    /// Phone number.
    pub phone: Option<String>,
}

/// Handler for order-summary.
pub async fn customer_order_summary(
    State(state): State<Arc<OrdersState>>,
    Extension(ctx): Extension<Arc<TenantContext>>,
    Query(q): Query<PhoneQuery>,
) -> Response {
    let Some(phone) = q.phone.filter(|p| !p.is_empty()) else {
        return err_response_pub(
            &HttpError::bad_request("Phone number required"),
            "/api/customers/order-summary",
        );
    };
    run(
        state.clone(),
        &ctx,
        "/api/customers/order-summary",
        |tid| async move {
            let Some(normalized) = normalize_phone(&phone) else {
                return Ok(json!({ "customer": null, "summary": null, "recentOrders": [] }));
            };
            let variants = phone_variants(&normalized);
            let summary = with_tenant(&state.db, tid, TxOptions::default(), |conn| {
                Box::pin(async move { rw::order_summary(conn, tid, &variants).await })
            })
            .await
            .map_err(|ApiErr(e)| e)?;
            Ok(summary.unwrap_or_else(
                || json!({ "customer": null, "summary": null, "recentOrders": [] }),
            ))
        },
    )
    .await
}

async fn set_blocked(
    state: Arc<OrdersState>,
    ctx: Arc<TenantContext>,
    id: String,
    status: &'static str,
) -> Response {
    run(state.clone(), &ctx, "/api/customers", |tid| async move {
        let id = parse_id(&id, "Customer")?;
        let done = with_tenant(&state.db, tid, TxOptions::default(), |conn| {
            Box::pin(async move { rw::set_customer_status(conn, tid, id, status).await })
        })
        .await
        .map_err(|ApiErr(e)| e)?;
        if !done {
            return Err(HttpError::not_found("Customer not found"));
        }
        Ok(json!({ "success": true }))
    })
    .await
}

/// POST /api/customers/:id/block
pub async fn block_customer(
    State(state): State<Arc<OrdersState>>,
    Extension(ctx): Extension<Arc<TenantContext>>,
    Path(id): Path<String>,
) -> Response {
    set_blocked(state, ctx, id, "suspended").await
}

/// POST /api/customers/:id/unblock
pub async fn unblock_customer(
    State(state): State<Arc<OrdersState>>,
    Extension(ctx): Extension<Arc<TenantContext>>,
    Path(id): Path<String>,
) -> Response {
    set_blocked(state, ctx, id, "active").await
}

const COUPON_COLS: &[(&str, &str, Col)] = &[
    ("code", "code", Col::Text),
    ("type", "type", Col::Text),
    ("value", "value", Col::Money),
    ("minOrderValue", "minOrderValue", Col::Money),
    ("percentageCap", "percentageCap", Col::Money),
    ("maxUses", "maxUses", Col::Int),
    ("maxUsesPerCustomer", "maxUsesPerCustomer", Col::Int),
    ("startsAt", "startsAt", Col::Ts),
    ("expiresAt", "expiresAt", Col::Ts),
    ("isActive", "isActive", Col::Bool),
    // No "description" column on Coupon (schema.prisma model Coupon);
    // allowlisting it 500s any create/patch that sends the key.
];

/// GET /api/coupons
pub async fn list_coupons(
    State(state): State<Arc<OrdersState>>,
    Extension(ctx): Extension<Arc<TenantContext>>,
) -> Response {
    run(state.clone(), &ctx, "/api/coupons", |tid| async move {
        let rows = with_tenant(&state.db, tid, TxOptions::default(), |conn| {
            Box::pin(async move { rw::list_rows(conn, "\"Coupon\"", tid).await })
        })
        .await
        .map_err(|ApiErr(e)| e)?;
        Ok(Value::Array(rows))
    })
    .await
}

/// POST /api/coupons — type gate exact.
pub async fn create_coupon(
    State(state): State<Arc<OrdersState>>,
    Extension(ctx): Extension<Arc<TenantContext>>,
    Json(body): Json<Value>,
) -> Response {
    if !matches!(
        body.get("type").and_then(Value::as_str),
        Some("flat" | "percentage")
    ) {
        return err_response_pub(
            &HttpError::bad_request("Coupon type must be flat or percentage"),
            "/api/coupons",
        );
    }
    run(state.clone(), &ctx, "/api/coupons", |tid| async move {
        with_tenant(&state.db, tid, TxOptions::default(), |conn| {
            Box::pin(
                async move { rw::insert_row(conn, "\"Coupon\"", tid, &body, COUPON_COLS).await },
            )
        })
        .await
        .map_err(|ApiErr(e)| e)
    })
    .await
}

/// PUT /api/coupons/:id
pub async fn update_coupon(
    State(state): State<Arc<OrdersState>>,
    Extension(ctx): Extension<Arc<TenantContext>>,
    Path(id): Path<String>,
    Json(body): Json<Value>,
) -> Response {
    run(state.clone(), &ctx, "/api/coupons", |tid| async move {
        let id = parse_id(&id, "Coupon")?;
        with_tenant(&state.db, tid, TxOptions::default(), |conn| {
            Box::pin(
                async move { rw::patch_row(conn, "\"Coupon\"", tid, id, &body, COUPON_COLS).await },
            )
        })
        .await
        .map_err(|ApiErr(e)| e)?
        .ok_or_else(|| HttpError::not_found("Coupon not found"))
    })
    .await
}

/// DELETE /api/coupons/:id
pub async fn delete_coupon(
    State(state): State<Arc<OrdersState>>,
    Extension(ctx): Extension<Arc<TenantContext>>,
    Path(id): Path<String>,
) -> Response {
    run(state.clone(), &ctx, "/api/coupons", |tid| async move {
        let id = parse_id(&id, "Coupon")?;
        let done = with_tenant(&state.db, tid, TxOptions::default(), |conn| {
            Box::pin(async move { rw::delete_row(conn, "\"Coupon\"", tid, id).await })
        })
        .await
        .map_err(|ApiErr(e)| e)?;
        if !done {
            return Err(HttpError::not_found("Coupon not found"));
        }
        Ok(json!({ "message": "Coupon deleted" }))
    })
    .await
}

/// POST /api/coupons/:id/deactivate — pause a live coupon without
/// a full-replace PUT (cycle-16: AUDITTEST16 could not be paused
/// or deleted; edit/delete 500'd on the deployed image).
pub async fn deactivate_coupon(
    State(state): State<Arc<OrdersState>>,
    Extension(ctx): Extension<Arc<TenantContext>>,
    Path(id): Path<String>,
) -> Response {
    set_coupon_active(state, ctx, id, false).await
}

/// POST /api/coupons/:id/activate
pub async fn activate_coupon(
    State(state): State<Arc<OrdersState>>,
    Extension(ctx): Extension<Arc<TenantContext>>,
    Path(id): Path<String>,
) -> Response {
    set_coupon_active(state, ctx, id, true).await
}

async fn set_coupon_active(
    state: Arc<OrdersState>,
    ctx: Arc<TenantContext>,
    id: String,
    is_active: bool,
) -> Response {
    run(state.clone(), &ctx, "/api/coupons", |tid| async move {
        let id = parse_id(&id, "Coupon")?;
        let body = json!({ "isActive": is_active });
        with_tenant(&state.db, tid, TxOptions::default(), |conn| {
            Box::pin(
                async move { rw::patch_row(conn, "\"Coupon\"", tid, id, &body, COUPON_COLS).await },
            )
        })
        .await
        .map_err(|ApiErr(e)| e)?
        .ok_or_else(|| HttpError::not_found("Coupon not found"))
    })
    .await
}

/// GET /api/coupons/:id/usage?page&perPage
pub async fn coupon_usage(
    State(state): State<Arc<OrdersState>>,
    Extension(ctx): Extension<Arc<TenantContext>>,
    Path(id): Path<String>,
    Query(q): Query<super::dto::PageQuery>,
) -> Response {
    let page = q.page.unwrap_or(1);
    if page < 1 {
        return err_response_pub(&HttpError::bad_request("Invalid page"), "/api/coupons");
    }
    let per = q.per_page.unwrap_or(20);
    if per < 1 {
        return err_response_pub(&HttpError::bad_request("Invalid perPage"), "/api/coupons");
    }
    run(state.clone(), &ctx, "/api/coupons", |tid| async move {
        let id = parse_id(&id, "Coupon")?;
        let (rows, total) = with_tenant(&state.db, tid, TxOptions::default(), |conn| {
            Box::pin(async move { rw::coupon_usage(conn, tid, id, per, (page - 1) * per).await })
        })
        .await
        .map_err(|ApiErr(e)| e)?;
        Ok(json!({ "data": rows, "total": total, "page": page, "perPage": per }))
    })
    .await
}

const DISCOUNT_COLS: &[(&str, &str, Col)] = &[
    ("title", "title", Col::Text),
    ("scope", "scope", Col::Text),
    ("categoryIds", "categoryIds", Col::TextArr),
    ("productIds", "productIds", Col::TextArr),
    ("variantIds", "variantIds", Col::TextArr),
    ("type", "type", Col::Text),
    ("value", "value", Col::Money),
    ("minOrderAmount", "minOrderAmount", Col::Money),
    ("minQuantity", "minQuantity", Col::Int),
    ("excludeSaleItems", "excludeSaleItems", Col::Bool),
    ("maxDiscountAmount", "maxDiscountAmount", Col::Money),
    ("combineWithCoupon", "combineWithCoupon", Col::Bool),
    ("maxUses", "maxUses", Col::Int),
    ("maxUsesPerCustomer", "maxUsesPerCustomer", Col::Int),
    ("firstOrderOnly", "firstOrderOnly", Col::Bool),
    ("priority", "priority", Col::Int),
    ("startsAt", "startsAt", Col::Ts),
    ("endsAt", "endsAt", Col::Ts),
    ("isActive", "isActive", Col::Bool),
];

/// GET /api/discounts
pub async fn list_discounts(
    State(state): State<Arc<OrdersState>>,
    Extension(ctx): Extension<Arc<TenantContext>>,
) -> Response {
    run(state.clone(), &ctx, "/api/discounts", |tid| async move {
        let rows = with_tenant(&state.db, tid, TxOptions::default(), |conn| {
            Box::pin(async move { rw::list_rows(conn, "\"Discount\"", tid).await })
        })
        .await
        .map_err(|ApiErr(e)| e)?;
        Ok(Value::Array(rows))
    })
    .await
}

/// GET /api/discounts/active — public summaries.
pub async fn active_discounts(
    State(state): State<Arc<OrdersState>>,
    Extension(ctx): Extension<Arc<TenantContext>>,
) -> Response {
    run(
        state.clone(),
        &ctx,
        "/api/discounts/active",
        |tid| async move {
            let rows = with_tenant(&state.db, tid, TxOptions::default(), |conn| {
                Box::pin(async move { rw::active_discounts(conn, tid).await })
            })
            .await
            .map_err(|ApiErr(e)| e)?;
            let summaries: Vec<Value> = rows
                .iter()
                .map(|r| {
                    json!({
                        "id": r["id"], "title": r["title"], "scope": r["scope"],
                        "type": r["type"], "value": r["value"],
                        "minOrderAmount": r["minOrderAmount"], "minQuantity": r["minQuantity"],
                        "excludeSaleItems": r["excludeSaleItems"],
                        "maxDiscountAmount": r["maxDiscountAmount"],
                        "combineWithCoupon": r["combineWithCoupon"],
                        "firstOrderOnly": r["firstOrderOnly"], "priority": r["priority"],
                        "startsAt": r["startsAt"], "endsAt": r["endsAt"],
                    })
                })
                .collect();
            Ok(Value::Array(summaries))
        },
    )
    .await
}

/// GET /api/discounts/:id
pub async fn get_discount(
    State(state): State<Arc<OrdersState>>,
    Extension(ctx): Extension<Arc<TenantContext>>,
    Path(id): Path<String>,
) -> Response {
    run(state.clone(), &ctx, "/api/discounts", |tid| async move {
        let id = parse_id(&id, "Discount")?;
        with_tenant(&state.db, tid, TxOptions::default(), |conn| {
            Box::pin(async move { rw::get_row(conn, "\"Discount\"", tid, id).await })
        })
        .await
        .map_err(|ApiErr(e)| e)?
        .ok_or_else(|| HttpError::not_found("Discount not found"))
    })
    .await
}

/// GET /api/discounts/:id/applications
pub async fn discount_applications(
    State(state): State<Arc<OrdersState>>,
    Extension(ctx): Extension<Arc<TenantContext>>,
    Path(id): Path<String>,
) -> Response {
    run(state.clone(), &ctx, "/api/discounts", |tid| async move {
        let id = parse_id(&id, "Discount")?;
        let rows = with_tenant(&state.db, tid, TxOptions::default(), |conn| {
            Box::pin(async move {
                if rw::get_row(conn, "\"Discount\"", tid, id).await?.is_none() {
                    return Err(ApiErr(HttpError::not_found("Discount not found")));
                }
                rw::discount_applications(conn, tid, id).await
            })
        })
        .await
        .map_err(|ApiErr(e)| e)?;
        Ok(Value::Array(rows))
    })
    .await
}

/// POST /api/discounts — scope target gate (CATEGORY/PRODUCT need ids).
pub async fn create_discount(
    State(state): State<Arc<OrdersState>>,
    Extension(ctx): Extension<Arc<TenantContext>>,
    Json(body): Json<Value>,
) -> Response {
    let scope = body
        .get("scope")
        .and_then(Value::as_str)
        .unwrap_or_default();
    let empty = |k: &str| {
        body.get(k)
            .and_then(Value::as_array)
            .map(|a| a.is_empty())
            .unwrap_or(true)
    };
    if (scope == "CATEGORY" && empty("categoryIds")) || (scope == "PRODUCT" && empty("productIds"))
    {
        return err_response_pub(
            &HttpError::bad_request("Discount scope requires target ids"),
            "/api/discounts",
        );
    }
    run(state.clone(), &ctx, "/api/discounts", |tid| async move {
        with_tenant(&state.db, tid, TxOptions::default(), |conn| {
            Box::pin(async move {
                rw::insert_row(conn, "\"Discount\"", tid, &body, DISCOUNT_COLS).await
            })
        })
        .await
        .map_err(|ApiErr(e)| e)
    })
    .await
}

/// PUT /api/discounts/:id
pub async fn update_discount(
    State(state): State<Arc<OrdersState>>,
    Extension(ctx): Extension<Arc<TenantContext>>,
    Path(id): Path<String>,
    Json(body): Json<Value>,
) -> Response {
    run(state.clone(), &ctx, "/api/discounts", |tid| async move {
        let id = parse_id(&id, "Discount")?;
        with_tenant(&state.db, tid, TxOptions::default(), |conn| {
            Box::pin(async move {
                rw::patch_row(conn, "\"Discount\"", tid, id, &body, DISCOUNT_COLS).await
            })
        })
        .await
        .map_err(|ApiErr(e)| e)?
        .ok_or_else(|| HttpError::not_found("Discount not found"))
    })
    .await
}

/// DELETE /api/discounts/:id -> {message:'Deleted'} (Node exact).
pub async fn delete_discount(
    State(state): State<Arc<OrdersState>>,
    Extension(ctx): Extension<Arc<TenantContext>>,
    Path(id): Path<String>,
) -> Response {
    run(state.clone(), &ctx, "/api/discounts", |tid| async move {
        let id = parse_id(&id, "Discount")?;
        let done = with_tenant(&state.db, tid, TxOptions::default(), |conn| {
            Box::pin(async move { rw::delete_row(conn, "\"Discount\"", tid, id).await })
        })
        .await
        .map_err(|ApiErr(e)| e)?;
        if !done {
            return Err(HttpError::not_found("Discount not found"));
        }
        Ok(json!({ "message": "Deleted" }))
    })
    .await
}

/// POST /api/discounts/evaluate {subtotal, quantity?} — ALL-scope
/// rules exact poisha; scoped rules need cart lines (remaining).
pub async fn evaluate_discounts(
    State(state): State<Arc<OrdersState>>,
    Extension(ctx): Extension<Arc<TenantContext>>,
    Json(body): Json<Value>,
) -> Response {
    run(
        state.clone(),
        &ctx,
        "/api/discounts/evaluate",
        |tid| async move {
            let subtotal: Decimal = body
                .get("subtotal")
                .and_then(|v| v.as_f64())
                .and_then(|v| Decimal::try_from(v).ok())
                .unwrap_or(Decimal::ZERO);
            let quantity = body.get("quantity").and_then(Value::as_i64).unwrap_or(0);
            let rules = with_tenant(&state.db, tid, TxOptions::default(), |conn| {
                Box::pin(async move { rw::active_discounts(conn, tid).await })
            })
            .await
            .map_err(|ApiErr(e)| e)?;
            let mut applied = Vec::new();
            let mut total = Decimal::ZERO;
            for rule in &rules {
                if rule["scope"].as_str() != Some("ALL") {
                    continue;
                }
                let min_amount: Decimal = rule["minOrderAmount"]
                    .as_str()
                    .and_then(|s| s.parse().ok())
                    .unwrap_or(Decimal::ZERO);
                if subtotal < min_amount {
                    continue;
                }
                if quantity < rule["minQuantity"].as_i64().unwrap_or(0) {
                    continue;
                }
                let value: Decimal = rule["value"]
                    .as_str()
                    .and_then(|s| s.parse().ok())
                    .unwrap_or(Decimal::ZERO);
                let mut amount = if rule["type"].as_str() == Some("PERCENTAGE") {
                    ecomate_domain::orders::round_money(subtotal * value / Decimal::from(100))
                } else {
                    value
                };
                if let Some(cap) = rule["maxDiscountAmount"]
                    .as_str()
                    .and_then(|s| s.parse::<Decimal>().ok())
                    && amount > cap
                {
                    amount = cap;
                }
                if amount > subtotal {
                    amount = subtotal;
                }
                if amount > Decimal::ZERO {
                    total += amount;
                    applied.push(json!({
                        "discountId": rule["id"], "title": rule["title"],
                        "amount": amount.to_string(),
                    }));
                }
            }
            Ok(json!({ "applied": applied, "totalDiscount": total.to_string() }))
        },
    )
    .await
}

#[cfg(test)]
mod tests {
    use super::COUPON_COLS;

    #[test]
    fn coupon_cols_persist_min_order_and_active() {
        let keys: Vec<&str> = COUPON_COLS.iter().map(|c| c.0).collect();
        assert!(keys.contains(&"minOrderValue"), "{keys:?}");
        assert!(keys.contains(&"isActive"), "{keys:?}");
        assert!(!keys.contains(&"description"), "{keys:?}");
    }
}
