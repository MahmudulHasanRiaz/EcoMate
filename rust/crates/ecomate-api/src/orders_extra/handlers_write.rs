//! Wave24 orders_extra writes: update, add/remove item,
//! staff-partial-return, bulk dispatch, staff list.
//! Conditional 501 only at named absent seams, after Node-order
//! guards and before any partial write.

use std::sync::Arc;

use axum::Json;
use axum::extract::{Extension, Path, State};
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use ecomate_core::error::HttpError;
use ecomate_db::{TxOptions, with_tenant};
use rust_decimal::Decimal;
use serde_json::{Value, json};
use sqlx::PgConnection;
use std::str::FromStr;
use uuid::Uuid;

use super::logic;
use super::repo;
use super::repo_write::{self as rw, WResult, WriteErr};
use crate::guard::AuthUser;
use crate::orders::{OrderActor, OrdersState};
use crate::tenant_middleware::TenantContext;

pub(super) struct Actor {
    pub(super) user_id: Option<String>,
    pub(super) email: Option<String>,
}

pub(super) fn actor(a: &Option<Extension<OrderActor>>, u: &Option<Extension<AuthUser>>) -> Actor {
    let user_id = a
        .as_ref()
        .and_then(|Extension(x)| x.user_id.clone())
        .filter(|s| !s.is_empty())
        .or_else(|| u.as_ref().map(|Extension(x)| x.user_id.clone()))
        .filter(|s| !s.is_empty());
    let email = a
        .as_ref()
        .and_then(|Extension(x)| x.email.clone())
        .filter(|s| !s.is_empty())
        .or_else(|| u.as_ref().map(|Extension(x)| x.email.clone()))
        .filter(|s| !s.is_empty());
    Actor { user_id, email }
}

pub(super) fn render(result: WResult<Value>, status: u16, path: &str) -> Response {
    match result {
        Ok(v) => (
            StatusCode::from_u16(status).unwrap_or(StatusCode::OK),
            Json(v),
        )
            .into_response(),
        Err(WriteErr::Http(e)) => {
            let s = StatusCode::from_u16(e.status).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR);
            (s, Json(e.body(path, &logic::now_iso()))).into_response()
        }
        Err(WriteErr::Body(code, mut body)) => {
            if let Some(m) = body.as_object_mut() {
                m.insert("timestamp".into(), json!(logic::now_iso()));
                m.insert("path".into(), json!(path));
            }
            (
                StatusCode::from_u16(code).unwrap_or(StatusCode::CONFLICT),
                Json(body),
            )
                .into_response()
        }
    }
}

pub(super) async fn run<F>(
    state: &Arc<OrdersState>,
    ctx: &TenantContext,
    status: u16,
    path: &str,
    f: F,
) -> Response
where
    F: for<'c> FnOnce(
            &'c mut PgConnection,
            String,
        ) -> std::pin::Pin<
            Box<dyn std::future::Future<Output = WResult<Value>> + Send + 'c>,
        > + Send
        + 'static,
{
    let tid = match Uuid::parse_str(&ctx.tenant_id) {
        Ok(t) => t,
        Err(_) => {
            return render(Err(WriteErr::Http(HttpError::internal())), status, path);
        }
    };
    let tid_str = tid.to_string();
    let result = with_tenant(&state.db, tid, TxOptions::default(), move |conn| {
        Box::pin(async move { f(conn, tid_str).await })
    })
    .await;
    render(result, status, path)
}

pub(super) fn stamp(entry: &mut Value, email: &Option<String>) {
    if let (Some(m), Some(e)) = (entry.as_object_mut(), email) {
        m.insert("performedBy".into(), json!(e));
    }
}

pub(super) fn push_timeline(timeline: &Value, entry: Value) -> Value {
    let mut arr = timeline.as_array().cloned().unwrap_or_default();
    arr.push(entry);
    Value::Array(arr)
}

pub(super) fn assign_for(actor: &Actor, assigned: &Option<String>) -> Option<String> {
    if logic::should_auto_assign(actor.user_id.as_deref(), assigned.as_deref()) {
        actor.user_id.clone()
    } else {
        None
    }
}

pub(super) fn dec_str(s: &str) -> Decimal {
    Decimal::from_str(s).unwrap_or_default()
}

// ── PUT /api/orders/{id} ────────────────────────────────────────────

pub async fn update_order(
    State(state): State<Arc<OrdersState>>,
    Extension(ctx): Extension<Arc<TenantContext>>,
    Path(id): Path<String>,
    a: Option<Extension<OrderActor>>,
    u: Option<Extension<AuthUser>>,
    Json(body): Json<Value>,
) -> Response {
    let act = actor(&a, &u);
    let path = format!("/api/orders/{id}");
    run(&state, &ctx, 200, &path, move |conn, tid| {
        Box::pin(async move {
            let o = logic::req_obj(&body)?.clone();
            // DTO validation (class-validator equivalents).
            let shipping_charge = logic::opt_dec(&o, "shippingCharge", Some(2), false)?;
            let discount = logic::opt_dec(&o, "discount", None, false)?;
            let discount_type =
                logic::opt_enum(&o, "discountType", &["flat", "percentage"])?;
            let selected = logic::opt_string(&o, "selectedShippingOptionId")?;
            let customer_notes = logic::opt_string(&o, "customerNotes")?;
            let office_notes = logic::opt_string(&o, "officeNotes")?;
            let shipping_addr = logic::opt_object(&o, "shippingAddress")?;
            let billing_addr = logic::opt_object(&o, "billingAddress")?;
            let shipping_cost = logic::opt_dec(&o, "shippingCost", None, true)?;
            let shipping_cost_src = logic::opt_enum(
                &o,
                "shippingCostSource",
                &["manual", "courier_default"],
            )?;
            let _ = logic::opt_bool(&o, "updateCustomerProfile")?;
            let _ = logic::opt_string(&o, "gatewayCode")?;
            let _ = logic::opt_string(&o, "accountId")?;
            let _ = logic::opt_dec(&o, "partialAmount", Some(2), false)?;
            let payment_opt = logic::opt_enum(
                &o,
                "paymentOptionType",
                &["FULL_PAYMENT", "PARTIAL_PAYMENT", "CASH_ON_DELIVERY"],
            )?;

            let row = rw::order_row(conn, &tid, &id).await?;
            let row = match row {
                Some(r) if !r.trashed => r,
                _ => return Err(HttpError::not_found("Order not found").into()),
            };
            // Edit-lock gate.
            if let Some(uid) = &act.user_id
                && let Some(lock) = repo::find_lock(conn, &tid, &id).await?
            {
                    let live = lock.get("live").and_then(Value::as_bool) == Some(true);
                    let holder = lock.get("userId").and_then(Value::as_str);
                    if live && holder != Some(uid.as_str()) {
                        let name = lock.get("userName").and_then(Value::as_str);
                        let msg = match name {
                            Some(n) if !n.is_empty() => format!(
                                "This order is currently being edited by {n}. Take over the edit lock before saving."
                            ),
                            _ => "This order is currently being edited by another staff member. Take over the edit lock before saving.".to_string(),
                        };
                        let mut lock_out = lock.clone();
                        if let Some(m) = lock_out.as_object_mut() {
                            m.remove("live");
                            m.remove("heartbeatAt");
                        }
                        return Err(WriteErr::Body(
                            409,
                            json!({"statusCode":409,"code":"ORDER_LOCKED",
                                   "message":msg,"lock":lock_out}),
                        ));
                    }
            }
            let items = o.get("items").filter(|v| !v.is_null()).cloned();
            if let Some(items_v) = &items {
                rw::assert_items_editable(row.status.as_deref())?;
                if let Some(arr) = items_v.as_array() {
                    for it in arr {
                        if logic::is_manual(it) {
                            logic::validate_manual_item(it)?;
                        }
                    }
                }
            }
            // Seam legs: no partial write.
            let mut seams: Vec<&str> = Vec::new();
            if items.is_some() {
                seams.push("stock release/re-reserve + combo snapshots (operateManagedInTx/operatePhysicalInTx)");
            }
            if o.get("customerInfo").map(|v| !v.is_null()).unwrap_or(false) {
                seams.push("customer profile/phone update");
            }
            if payment_opt.is_some() {
                seams.push("payment-row/journal update");
            }
            if !seams.is_empty() {
                return Err(logic::seam(&seams.join(" + ")).into());
            }

            // Timeline entries (Node order: shipping, discount, cost).
            let now = logic::now_iso();
            let mut timeline = row.timeline.clone();
            if let Some(sc) = shipping_charge {
                let old = dec_str(&row.shipping_charge);
                if sc != old {
                    let mut e = json!({"type":"shipping","visibility":"public",
                        "timestamp":now,"oldValue":logic::dec_number(old),
                        "newValue":logic::dec_number(sc),
                        "note":format!("Shipping: ৳{} → ৳{}",
                            old.normalize(), sc.normalize())});
                    stamp(&mut e, &act.email);
                    timeline = push_timeline(&timeline, e);
                }
            }
            if discount.is_some() || discount_type.is_some() {
                let old = dec_str(&row.discount);
                let new = discount.unwrap_or(old);
                let log_type = discount_type
                    .clone()
                    .unwrap_or_else(|| row.discount_type.clone().unwrap_or("flat".into()));
                if new != old || discount_type.is_some() {
                    let mut e = json!({"type":"discount","visibility":"public",
                        "timestamp":now,"oldValue":logic::dec_number(old),
                        "newValue":logic::dec_number(new),
                        "discountType":log_type,
                        "note":format!("Discount changed to ৳{} ({})",
                            new.normalize(), log_type)});
                    stamp(&mut e, &act.email);
                    timeline = push_timeline(&timeline, e);
                }
            }
            let cost_present = o.contains_key("shippingCost");
            if cost_present {
                let (cost, src) = match shipping_cost {
                    None => (None, None),
                    Some(c) => (
                        Some(c),
                        Some(shipping_cost_src.clone().unwrap_or("manual".into())),
                    ),
                };
                let mut e = json!({"type":"fulfillment-cost",
                    "visibility":"private","timestamp":now,
                    "oldValue":row.shipping_cost.as_deref().map(|s|
                        logic::dec_number(dec_str(s))),
                    "newValue":cost.map(logic::dec_number),
                    "shippingCostSource":src,
                    "note":match cost {
                        None => "Fulfillment cost cleared (not recorded)".to_string(),
                        Some(c) => format!("Fulfillment cost: ৳{} ({})",
                            c.normalize(), src.clone().unwrap_or_default()),
                    }});
                stamp(&mut e, &act.email);
                timeline = push_timeline(&timeline, e);
            }

            // Patch row, then totals rewrite.
            let assign = assign_for(&act, &row.assigned);
            sqlx::query(
                r#"UPDATE "Order" SET
                     "shippingCharge" = COALESCE($3::numeric, "shippingCharge"),
                     "shippingChargeOverridden" = CASE WHEN $3 IS NULL
                       THEN "shippingChargeOverridden" ELSE true END,
                     "selectedShippingOptionId" = CASE WHEN $4 THEN $5
                       ELSE "selectedShippingOptionId" END,
                     discount = COALESCE($6::numeric, discount),
                     "discountType" = COALESCE($7, "discountType"),
                     "customerNotes" = COALESCE($8, "customerNotes"),
                     "officeNotes" = COALESCE($9, "officeNotes"),
                     "shippingAddress" = COALESCE($10::jsonb, "shippingAddress"),
                     "billingAddress" = COALESCE($11::jsonb, "billingAddress"),
                     "shippingCost" = CASE WHEN $12 THEN $13::numeric
                       ELSE "shippingCost" END,
                     "shippingCostSource" = CASE WHEN $12 THEN $14
                       ELSE "shippingCostSource" END
                   WHERE tenant_id = $1::uuid AND id = $2"#,
            )
            .bind(&tid)
            .bind(&id)
            .bind(shipping_charge.map(logic::money2))
            .bind(selected.is_some())
            .bind(selected.filter(|s| !s.is_empty()))
            .bind(discount.map(logic::money2))
            .bind(&discount_type)
            .bind(&customer_notes)
            .bind(&office_notes)
            .bind(shipping_addr.map(|v| v.to_string()))
            .bind(billing_addr.map(|v| v.to_string()))
            .bind(cost_present)
            .bind(shipping_cost.map(logic::money2))
            .bind(if cost_present && shipping_cost.is_some() {
                Some(shipping_cost_src.unwrap_or("manual".into()))
            } else {
                None
            })
            .execute(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            tracing::warn!(
                "orders_extra update: analytics/COD-alert/payment-journal post-legs not wired"
            );
            rw::rewrite_order(conn, &tid, &id, &timeline, assign.as_deref()).await
        })
    })
    .await
}

// ── POST /api/orders/{id}/items ─────────────────────────────────────

pub async fn add_item(
    State(state): State<Arc<OrdersState>>,
    Extension(ctx): Extension<Arc<TenantContext>>,
    Path(id): Path<String>,
    a: Option<Extension<OrderActor>>,
    u: Option<Extension<AuthUser>>,
    Json(body): Json<Value>,
) -> Response {
    let act = actor(&a, &u);
    let path = format!("/api/orders/{id}/items");
    run(&state, &ctx, 201, &path, move |conn, tid| {
        Box::pin(async move {
            let row = rw::order_row(conn, &tid, &id).await?;
            let row = match row {
                Some(r) if !r.trashed => r,
                _ => return Err(HttpError::not_found("Order not found").into()),
            };
            rw::assert_items_editable(row.status.as_deref())?;
            if logic::is_manual(&body) {
                logic::validate_manual_item(&body)?;
                let name = body
                    .get("manualName")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .trim()
                    .to_string();
                let qty = body.get("quantity").and_then(Value::as_i64).unwrap_or(0);
                let price = body.get("price").and_then(logic::dec).unwrap_or_default();
                let (cost, cost_type) = match body.get("cost").and_then(logic::dec) {
                    Some(c) => (c, "actual"),
                    None => (price, "not_set"),
                };
                rw::insert_manual_item(conn, &tid, &id, &name, qty, price, cost, cost_type)
                    .await?;
                let mut e = json!({"type":"item_added","visibility":"public",
                    "timestamp":logic::now_iso(),
                    "note":format!("Manual item added: {name} ({qty}x @ ৳{})",
                        price.normalize())});
                stamp(&mut e, &act.email);
                let timeline = push_timeline(&row.timeline, e);
                let assign = assign_for(&act, &row.assigned);
                return rw::rewrite_order(conn, &tid, &id, &timeline, assign.as_deref()).await;
            }
            let pid = body
                .get("productId")
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty());
            let pid = match pid {
                Some(p) => p.to_string(),
                None => {
                    return Err(HttpError::bad_request(
                        "An item must reference a product, or be a manual item (isManual).",
                    )
                    .into());
                }
            };
            let qty = body.get("quantity").and_then(Value::as_i64).unwrap_or(0);
            if body
                .get("customization")
                .map(|v| !v.is_null())
                .unwrap_or(false)
            {
                if let Some(s) = row.status.as_deref()
                    && logic::CUSTOMIZATION_BLOCKED.contains(&s)
                {
                        return Err(WriteErr::Body(
                            409,
                            json!({"statusCode":409,
                                "code":"ORDER_CUSTOMIZATION_LOCKED",
                                "statusName":s,
                                "message":format!(
                                  "Customization of a \"{s}\" order can no longer be changed — it stays editable only until the order is Packed.")}),
                        ));
                }
                rw::product_guard(
                    conn,
                    &tid,
                    &pid,
                    body.get("variantId").and_then(Value::as_str),
                    qty,
                )
                .await?;
                return Err(logic::seam(
                    "customization snapshot + stock reserve (operateManagedInTx/operatePhysicalInTx)",
                )
                .into());
            }
            rw::product_guard(
                conn,
                &tid,
                &pid,
                body.get("variantId").and_then(Value::as_str),
                qty,
            )
            .await?;
            Err(logic::seam(
                "stock reserve (operateManagedInTx/operatePhysicalInTx)",
            )
            .into())
        })
    })
    .await
}

// ── DELETE /api/orders/{id}/items/{p2} ──────────────────────────────

pub async fn remove_item(
    State(state): State<Arc<OrdersState>>,
    Extension(ctx): Extension<Arc<TenantContext>>,
    Path((id, item_id)): Path<(String, String)>,
    a: Option<Extension<OrderActor>>,
    u: Option<Extension<AuthUser>>,
) -> Response {
    let act = actor(&a, &u);
    let path = format!("/api/orders/{id}/items/{item_id}");
    run(&state, &ctx, 200, &path, move |conn, tid| {
        Box::pin(async move {
            let row = rw::order_row(conn, &tid, &id).await?;
            let row = match row {
                Some(r) if !r.trashed => r,
                _ => return Err(HttpError::not_found("Order not found").into()),
            };
            rw::assert_items_editable(row.status.as_deref())?;
            let items = rw::order_items(conn, &tid, &id).await?;
            let item = items.iter().find(|i| i.id == item_id);
            let item = match item {
                Some(i) => i,
                None => return Err(HttpError::not_found("Order item not found").into()),
            };
            let manual = item.is_manual && item.product_id.is_none();
            if !manual && !item.deducted {
                return Err(
                    logic::seam("stock release (operateManagedInTx/operatePhysicalInTx)").into(),
                );
            }
            let label = item.manual_name.clone().unwrap_or_else(|| {
                item.product_id
                    .as_deref()
                    .unwrap_or("")
                    .chars()
                    .take(8)
                    .collect()
            });
            let note = format!(
                "Item removed: {label} ({}x @ ৳{})",
                item.quantity,
                dec_str(&item.price).normalize()
            );
            let deleted = rw::delete_item(conn, &tid, &id, &item_id, manual).await?;
            if !deleted {
                return Err(HttpError::not_found("Order item not found").into());
            }
            let mut e = json!({"type":"item_removed","visibility":"public",
                "timestamp":logic::now_iso(),"note":note});
            stamp(&mut e, &act.email);
            let timeline = push_timeline(&row.timeline, e);
            let assign = assign_for(&act, &row.assigned);
            rw::rewrite_order(conn, &tid, &id, &timeline, assign.as_deref()).await
        })
    })
    .await
}
