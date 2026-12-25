//! Scanner execute (Node scanner/purposes/*.purpose.ts): every
//! purpose delegates to the same Rust domain handler the admin UI
//! uses — dispatch status, RTN finalize (with scanner damage
//! items), orders status, returns mark-received. No scanner-only
//! mutation logic; eligibility/idempotency live in those funnels.
//! Result shapes/messages are Node ScanResult exact.
use super::dto::*;
use super::handlers::{ScannerState, generic_resolve};
use crate::guard::AuthUser;
use crate::tenant_middleware::TenantContext;
use axum::Json;
use axum::extract::{Extension, Path, State};
use ecomate_db::{AccessMode, TxOptions, with_tenant};
use serde_json::{Value, json};
use std::sync::Arc;
use uuid::Uuid;

#[derive(Default)]
pub(super) struct ScanParams {
    pub purpose: String,
    pub identifier: String,
    pub dispatch_id: Option<String>,
    pub dispatch_ids: Vec<String>,
    pub order_id: Option<String>,
    pub order_ids: Vec<String>,
    pub target_status_id: Option<String>,
    pub return_id: Option<String>,
    pub exchange_id: Option<String>,
    pub items: Vec<Value>,
}

#[allow(dead_code)]
pub(super) struct Actor {
    pub user_id: String,
    pub email: String,
}

type Ctx = Option<Extension<TenantContext>>;
type User = Option<Extension<AuthUser>>;

fn ro() -> TxOptions {
    TxOptions {
        access_mode: AccessMode::ReadOnly,
        ..Default::default()
    }
}

fn result(status: &str, identifier: &str, title: String, message: String) -> Value {
    json!({"status": status, "identifier": identifier,
           "title": title, "message": message})
}

/// Node `e?.response?.message ?? e?.message`, arrays joined.
fn err_message(message: &Value) -> String {
    match message {
        Value::String(s) => s.clone(),
        Value::Array(a) => a
            .iter()
            .filter_map(Value::as_str)
            .collect::<Vec<_>>()
            .join(", "),
        _ => "Request failed.".into(),
    }
}

async fn read_row(
    s: &ScannerState,
    t: Uuid,
    sql: &'static str,
    id: &str,
) -> Result<Option<Value>, ApiError> {
    let id = id.to_string();
    with_tenant(&s.db, t, ro(), |conn| {
        Box::pin(async move {
            let r: Option<(Value,)> = sqlx::query_as(sql)
                .bind(t)
                .bind(&id)
                .fetch_optional(&mut *conn)
                .await
                .map_err(super::repo::db_err)?;
            Ok::<_, ApiError>(r.map(|x| x.0))
        })
    })
    .await
}

fn gs<'a>(v: &'a Value, k: &str) -> Option<&'a str> {
    v.get(k).and_then(Value::as_str)
}

// ---------------------------------------------------------- handed over

async fn handed_over_one(
    s: &ScannerState,
    t: Uuid,
    ctx: &Ctx,
    user: &User,
    identifier: &str,
    dispatch_id: Option<&str>,
) -> Result<Value, ApiError> {
    let dispatch = match dispatch_id {
        Some(id) => {
            read_row(
                s,
                t,
                r#"SELECT jsonb_build_object('id',d.id,'consignmentId',d."consignmentId",
                     'courier',d.courier::text,'status',d.status::text,
                     'orderId',d."orderId") AS j
                   FROM "Dispatch" d WHERE d.tenant_id=$1::uuid AND d.id=$2 LIMIT 1"#,
                id,
            )
            .await?
        }
        None => None,
    };
    let Some(dispatch) = dispatch else {
        return Ok(result(
            "error",
            identifier,
            "Dispatch not found".into(),
            "Dispatch not found.".into(),
        ));
    };
    let consignment = gs(&dispatch, "consignmentId").unwrap_or_default();
    let courier = dispatch.get("courier").cloned().unwrap_or(Value::Null);
    let status = gs(&dispatch, "status").unwrap_or_default();
    if status == "HANDED_OVER" {
        let mut r = result(
            "duplicate",
            identifier,
            format!("{consignment} — Already Handed Over"),
            "This dispatch was already handed over. No stock was deducted again.".into(),
        );
        r["courier"] = courier;
        r["oldState"] = json!("HANDED_OVER");
        r["newState"] = json!("HANDED_OVER");
        return Ok(r);
    }
    if status != "DISPATCHED" {
        let mut r = result(
            "error",
            identifier,
            format!("{consignment} — Not eligible"),
            format!(
                "This dispatch cannot be marked Handed Over from its current state ({status})."
            ),
        );
        r["courier"] = courier;
        r["oldState"] = json!(status);
        return Ok(r);
    }
    let id = gs(&dispatch, "id").unwrap_or_default().to_string();
    let outcome = crate::dispatch::update_dispatch_status(
        State(crate::dispatch::DispatchState { db: s.db.clone() }),
        ctx.clone(),
        user.clone(),
        Path(id.clone()),
        Json(json!({"status": "HANDED_OVER"})),
    )
    .await;
    match outcome {
        Ok(_) => {
            let mut r = result(
                "success",
                identifier,
                format!("{consignment} — Handed Over"),
                "Dispatch handed over to the courier. Stock deducted (idempotent).".into(),
            );
            r["courier"] = courier;
            r["oldState"] = json!("DISPATCHED");
            r["newState"] = json!("HANDED_OVER");
            r["details"] = json!({"dispatchId": id,
                "orderId": dispatch.get("orderId").cloned().unwrap_or(Value::Null)});
            Ok(r)
        }
        Err(e) => {
            let mut r = result(
                "error",
                identifier,
                format!("{consignment} — Handover failed"),
                err_message(&e.0.message),
            );
            r["courier"] = courier;
            r["oldState"] = json!(status);
            Ok(r)
        }
    }
}

// ---------------------------------------------------------- order status

async fn order_row(s: &ScannerState, t: Uuid, id: &str) -> Result<Option<Value>, ApiError> {
    read_row(
        s,
        t,
        r#"SELECT jsonb_build_object('id',o.id,'displayId',o."displayId",
             'kind',o.kind::text,'trashed',o."trashedAt" IS NOT NULL,
             'statusName',os.name) AS j
           FROM "Order" o
           LEFT JOIN "OrderStatus" os ON os.id=o."statusId" AND os.tenant_id=$1::uuid
           WHERE o.tenant_id=$1::uuid AND o.id=$2 LIMIT 1"#,
        id,
    )
    .await
}

/// Delegate to the orders status handler (transition gate + stock
/// legs). Err = Node-shaped message.
async fn apply_order_status(
    s: &ScannerState,
    ctx: &Ctx,
    order_id: &str,
    target_name: &str,
) -> Result<(), String> {
    let Some(Extension(c)) = ctx else {
        return Err("Tenant context required".into());
    };
    let resp = crate::orders::update_order_status(
        State(Arc::new(crate::orders::OrdersState { db: s.db.clone() })),
        Extension(Arc::new(c.clone())),
        Path(order_id.to_string()),
        Json(json!({"status": target_name})),
    )
    .await;
    let status = resp.status();
    let bytes = axum::body::to_bytes(resp.into_body(), 1 << 20)
        .await
        .map_err(|_| "Status update failed.".to_string())?;
    if status.is_success() {
        return Ok(());
    }
    let body: Value = serde_json::from_slice(&bytes).unwrap_or(Value::Null);
    Err(body
        .get("message")
        .map(err_message)
        .unwrap_or_else(|| "Status update failed.".into()))
}

async fn target_status_name(
    s: &ScannerState,
    t: Uuid,
    target_status_id: &str,
) -> Result<Option<String>, ApiError> {
    let row = read_row(
        s,
        t,
        r#"SELECT jsonb_build_object('name',os.name) AS j FROM "OrderStatus" os
           WHERE os.tenant_id=$1::uuid AND os.id=$2 LIMIT 1"#,
        target_status_id,
    )
    .await?;
    Ok(row.and_then(|r| gs(&r, "name").map(str::to_string)))
}

async fn order_status(
    s: &ScannerState,
    t: Uuid,
    ctx: &Ctx,
    p: &ScanParams,
) -> Result<Value, ApiError> {
    if !p.order_ids.is_empty() {
        let Some(target_id) = &p.target_status_id else {
            return Ok(result(
                "error",
                &p.identifier,
                "No target status".into(),
                "Select a target status before applying the batch.".into(),
            ));
        };
        let target_name = target_status_name(s, t, target_id).await?;
        let mut results: Vec<Value> = Vec::new();
        let (mut succeeded, mut failed) = (0i64, 0i64);
        for order_id in &p.order_ids {
            let order = order_row(s, t, order_id).await?;
            let Some(order) = order.filter(|o| o["trashed"] != json!(true)) else {
                results.push(json!({"orderId": order_id, "ok": false,
                                    "message": "Order not found."}));
                failed += 1;
                continue;
            };
            if gs(&order, "kind") == Some("RETURN") {
                results.push(json!({"orderId": order_id,
                    "displayId": order.get("displayId").cloned().unwrap_or(Value::Null),
                    "ok": false,
                    "message": "Return Order — managed by the return workflow."}));
                failed += 1;
                continue;
            }
            // Node updateStatus: unknown statusId -> 'Status not found'.
            let applied = match &target_name {
                None => Err("Status not found".to_string()),
                Some(name) => apply_order_status(s, ctx, order_id, name).await,
            };
            match applied {
                Ok(()) => {
                    results.push(json!({"orderId": order_id,
                        "displayId": order.get("displayId").cloned().unwrap_or(Value::Null),
                        "ok": true,
                        "oldStatus": gs(&order, "statusName").unwrap_or_default(),
                        "newStatus": target_name.clone().unwrap_or_default()}));
                    succeeded += 1;
                }
                Err(message) => {
                    results.push(json!({"orderId": order_id,
                        "displayId": order.get("displayId").cloned().unwrap_or(Value::Null),
                        "ok": false, "message": message}));
                    failed += 1;
                }
            }
        }
        let status = if failed == 0 {
            "success"
        } else if succeeded == 0 {
            "error"
        } else {
            "warning"
        };
        let mut r = result(
            status,
            &p.identifier,
            format!("Batch — {succeeded} updated, {failed} failed"),
            if failed == 0 {
                format!("All {succeeded} orders transitioned to the target status.")
            } else {
                format!(
                    "{succeeded} succeeded, {failed} rejected by the state machine (see details)."
                )
            },
        );
        r["details"] = json!({"results": results, "succeeded": succeeded,
                              "failed": failed, "targetStatusId": target_id});
        return Ok(r);
    }

    let (Some(order_id), Some(target_id)) = (&p.order_id, &p.target_status_id) else {
        return Ok(result(
            "error",
            &p.identifier,
            "Incomplete scan".into(),
            "An order and a target status are required.".into(),
        ));
    };
    let order = order_row(s, t, order_id).await?;
    let Some(order) = order.filter(|o| o["trashed"] != json!(true)) else {
        return Ok(result(
            "error",
            &p.identifier,
            "Order not found".into(),
            "Order not found.".into(),
        ));
    };
    let display = gs(&order, "displayId").unwrap_or_default().to_string();
    let old_name = gs(&order, "statusName").unwrap_or_default().to_string();
    if gs(&order, "kind") == Some("RETURN") {
        let mut r = result(
            "error",
            &p.identifier,
            format!("{display} — Return Order"),
            "This is a Return Order — its status is managed by the return workflow.".into(),
        );
        r["oldState"] = json!(old_name);
        return Ok(r);
    }
    let target_name = target_status_name(s, t, target_id).await?;
    let applied = match &target_name {
        None => Err("Status not found".to_string()),
        Some(name) => apply_order_status(s, ctx, order_id, name).await,
    };
    match applied {
        Ok(()) => {
            let new_name = target_name.unwrap_or_default();
            let mut r = result(
                "success",
                &p.identifier,
                format!("{display} — {new_name}"),
                format!("Order status changed {old_name} → {new_name}."),
            );
            r["oldState"] = json!(old_name);
            r["newState"] = json!(new_name);
            r["details"] = json!({"orderId": order_id});
            Ok(r)
        }
        Err(message) => {
            let mut r = result(
                "error",
                &p.identifier,
                format!("{display} — Status update failed"),
                message,
            );
            r["oldState"] = json!(old_name);
            Ok(r)
        }
    }
}

// ---------------------------------------------------------- dispatch return

async fn dispatch_return_one(
    s: &ScannerState,
    t: Uuid,
    ctx: &Ctx,
    user: &User,
    p: &ScanParams,
    dispatch_id: &str,
) -> Result<Value, ApiError> {
    let dispatch = read_row(
        s,
        t,
        r#"SELECT jsonb_build_object('consignmentId',d."consignmentId",
             'courier',d.courier::text,'status',d.status::text) AS j
           FROM "Dispatch" d WHERE d.tenant_id=$1::uuid AND d.id=$2 LIMIT 1"#,
        dispatch_id,
    )
    .await?;
    let consignment = dispatch
        .as_ref()
        .and_then(|d| gs(d, "consignmentId"))
        .unwrap_or_default()
        .to_string();
    let damage_items: Vec<(String, Option<String>, i64)> = p
        .items
        .iter()
        .map(|it| {
            (
                gs(it, "productId").unwrap_or_default().to_string(),
                gs(it, "variantId").map(str::to_string),
                it.get("damagedQuantity")
                    .and_then(Value::as_i64)
                    .unwrap_or(0),
            )
        })
        .collect();
    let outcome = crate::rtn::finalize_dispatch_return_items(
        crate::rtn::RtnState { db: s.db.clone() },
        ctx.clone(),
        user.clone(),
        dispatch_id.to_string(),
        damage_items,
    )
    .await;
    match outcome {
        Err(e) => {
            let mut r = result(
                "error",
                &p.identifier,
                format!(
                    "{} — Return failed",
                    if consignment.is_empty() {
                        p.identifier.as_str()
                    } else {
                        consignment.as_str()
                    }
                ),
                err_message(&e.0.message),
            );
            if let Some(d) = &dispatch {
                r["courier"] = d.get("courier").cloned().unwrap_or(Value::Null);
                r["oldState"] = d.get("status").cloned().unwrap_or(Value::Null);
            }
            Ok(r)
        }
        Ok(Json(v)) => {
            let d = v.get("dispatch").cloned().unwrap_or(Value::Null);
            if gs(&v, "outcome") == Some("already_returned") {
                let mut r = result(
                    "duplicate",
                    &p.identifier,
                    format!("{consignment} — Already Returned"),
                    "This return was already completed. No stock was restored again.".into(),
                );
                r["courier"] = d.get("courier").cloned().unwrap_or(Value::Null);
                r["oldState"] = d.get("status").cloned().unwrap_or(Value::Null);
                r["newState"] = d.get("status").cloned().unwrap_or(Value::Null);
                return Ok(r);
            }
            let restored = v
                .get("restoredItems")
                .and_then(Value::as_array)
                .cloned()
                .unwrap_or_default();
            let damaged_units: i64 = restored
                .iter()
                .map(|i| {
                    i.get("damagedQuantity")
                        .and_then(Value::as_i64)
                        .unwrap_or(0)
                })
                .sum();
            let restored_units: i64 = restored
                .iter()
                .map(|i| i.get("quantity").and_then(Value::as_i64).unwrap_or(0))
                .sum();
            let rtn = v.get("rtn").filter(|x| !x.is_null());
            let order = v.get("order").cloned().unwrap_or(Value::Null);
            let note = match rtn {
                Some(rtn) => format!(
                    "RTN {} → Returned; {} item(s) restored to stock.",
                    gs(rtn, "displayId").unwrap_or_default(),
                    restored.len()
                ),
                None => format!(
                    "Order {} → Returned; stock restored.",
                    gs(&order, "displayId").unwrap_or_default()
                ),
            };
            let mut r = result(
                "success",
                &p.identifier,
                format!("{consignment} — Returned"),
                if damaged_units > 0 {
                    format!(
                        "{note} {restored_units} unit(s) restored · {damaged_units} damaged (not restocked)."
                    )
                } else {
                    note
                },
            );
            r["courier"] = d.get("courier").cloned().unwrap_or(Value::Null);
            r["oldState"] = d.get("oldStatus").cloned().unwrap_or(Value::Null);
            r["newState"] = json!("RETURNED");
            r["details"] = json!({
                "dispatchId": d.get("id").cloned().unwrap_or(Value::Null),
                "orderId": order.get("id").cloned().unwrap_or(Value::Null),
                "orderStatus": order.get("status").cloned().unwrap_or(Value::Null),
                "rtnId": rtn.and_then(|x| x.get("id").cloned()).unwrap_or(Value::Null),
                "rtnDisplayId": rtn.and_then(|x| x.get("displayId").cloned()).unwrap_or(Value::Null),
                "restoredItems": restored,
                "restoredUnits": restored_units,
                "damagedUnits": damaged_units,
            });
            Ok(r)
        }
    }
}

// ---------------------------------------------------------- return receive

async fn return_receive(
    s: &ScannerState,
    t: Uuid,
    ctx: &Ctx,
    user: &User,
    p: &ScanParams,
) -> Result<Value, ApiError> {
    if let Some(return_id) = &p.return_id {
        return receive_return(s, t, ctx, user, p, return_id).await;
    }
    if let Some(exchange_id) = &p.exchange_id {
        let exchange = order_row(s, t, exchange_id).await?;
        let Some(exchange) = exchange.filter(|o| o["trashed"] != json!(true)) else {
            return Ok(result(
                "error",
                &p.identifier,
                "Exchange not found".into(),
                format!("No exchange found for \"{exchange_id}\"."),
            ));
        };
        let display = gs(&exchange, "displayId").unwrap_or(exchange_id);
        let mut r = result(
            "success",
            &p.identifier,
            format!("{display} — Exchange"),
            format!(
                "Exchange {display} ({}) is fulfilled through its own order flow — no stock action taken here.",
                gs(&exchange, "statusName").unwrap_or("unknown status")
            ),
        );
        r["details"] = json!({"exchangeId": exchange.get("id").cloned().unwrap_or(Value::Null),
                              "exchangeDisplayId": exchange.get("displayId").cloned().unwrap_or(Value::Null)});
        return Ok(r);
    }
    Ok(result(
        "error",
        &p.identifier,
        "Select a return or exchange".into(),
        "Select a return or exchange to continue.".into(),
    ))
}

async fn receive_return(
    s: &ScannerState,
    t: Uuid,
    ctx: &Ctx,
    user: &User,
    p: &ScanParams,
    return_id: &str,
) -> Result<Value, ApiError> {
    let ret = read_row(
        s,
        t,
        r#"SELECT jsonb_build_object('id',r.id,'displayId',r."displayId",
             'status',r.status::text,'orderId',r."orderId",
             'exchangeOrderId',r."exchangeOrderId",
             'stockReconciled',r."stockReconciled") AS j
           FROM "Return" r WHERE r.tenant_id=$1::uuid AND r.id=$2 LIMIT 1"#,
        return_id,
    )
    .await?;
    let Some(ret) = ret else {
        return Ok(result(
            "error",
            &p.identifier,
            "Return not found".into(),
            format!("No return found for \"{return_id}\"."),
        ));
    };
    let display = gs(&ret, "displayId").unwrap_or(return_id).to_string();
    // Cross-order guard (Node): scanned barcode selects the order,
    // returnId selects the leg; own RTN displayId needs no check;
    // exchange/return child of the leg's order is the same flow.
    let own_display = normalize_identifier(gs(&ret, "displayId").unwrap_or_default());
    if !p.identifier.is_empty() && normalize_identifier(&p.identifier) != own_display {
        let outcome = generic_resolve(s, t, &p.identifier).await?;
        let scanned_order = outcome
            .get("order")
            .filter(|o| !o.is_null())
            .and_then(|o| gs(o, "id").map(str::to_string))
            .or_else(|| {
                outcome
                    .get("dispatches")
                    .and_then(Value::as_array)
                    .and_then(|a| a.first())
                    .and_then(|d| gs(d, "orderId").map(str::to_string))
            });
        if let Some(scanned) = scanned_order
            && gs(&ret, "orderId") != Some(scanned.as_str())
        {
            let is_own_exchange = gs(&ret, "exchangeOrderId") == Some(scanned.as_str());
            let is_child = if is_own_exchange {
                false
            } else {
                let child = read_row(
                    s,
                    t,
                    r#"SELECT jsonb_build_object(
                         'exchangeOfOrderId',o."exchangeOfOrderId",
                         'returnOfOrderId',o."returnOfOrderId") AS j
                       FROM "Order" o WHERE o.tenant_id=$1::uuid AND o.id=$2 LIMIT 1"#,
                    &scanned,
                )
                .await?;
                child.is_some_and(|c| {
                    gs(&c, "exchangeOfOrderId") == gs(&ret, "orderId")
                        || gs(&c, "returnOfOrderId") == gs(&ret, "orderId")
                })
            };
            if !is_own_exchange && !is_child {
                return Ok(result(
                    "error",
                    &p.identifier,
                    format!("{display} — Wrong order"),
                    format!(
                        "Return {display} does not belong to this order. Scan the matching order barcode."
                    ),
                ));
            }
        }
    }
    if gs(&ret, "status") == Some("CLOSED") {
        return Ok(result(
            "error",
            &p.identifier,
            format!("{display} — Closed"),
            "This return is CLOSED and cannot be received.".into(),
        ));
    }
    if ret["stockReconciled"] == json!(true) || gs(&ret, "status") == Some("RESTOCKED") {
        return Ok(result(
            "duplicate",
            &p.identifier,
            format!("{display} — Already Received"),
            "This return was already received. No stock was restored again.".into(),
        ));
    }
    let body = if p.items.is_empty() {
        json!({})
    } else {
        json!({"items": p.items})
    };
    let outcome = crate::returns::mark_received(
        State(crate::returns::ReturnsState { db: s.db.clone() }),
        ctx.clone(),
        user.clone(),
        Path(return_id.to_string()),
        Json(body),
    )
    .await;
    match outcome {
        Err(e) => Ok(result(
            "error",
            &p.identifier,
            format!("{display} — Receive failed"),
            err_message(&e.0.message),
        )),
        Ok(Json(received)) => {
            let lines = received
                .get("items")
                .and_then(Value::as_array)
                .cloned()
                .unwrap_or_default();
            let received_units: i64 = lines
                .iter()
                .map(|l| l.get("quantity").and_then(Value::as_i64).unwrap_or(0))
                .sum();
            let damaged_units: i64 = lines
                .iter()
                .map(|l| {
                    l.get("damagedQuantity")
                        .and_then(Value::as_i64)
                        .unwrap_or(0)
                })
                .sum();
            let received_display = gs(&received, "displayId").unwrap_or(&display);
            let mut r = result(
                "success",
                &p.identifier,
                format!("{received_display} — Received"),
                if damaged_units > 0 {
                    format!(
                        "Return received — {} restored · {damaged_units} damaged (not restocked).",
                        (received_units - damaged_units).max(0)
                    )
                } else {
                    "Return received and restocked (idempotent per return).".into()
                },
            );
            r["details"] = json!({
                "returnId": received.get("id").cloned().unwrap_or_else(|| json!(return_id)),
                "returnDisplayId": received.get("displayId").cloned().unwrap_or_else(|| json!(display)),
                "orderId": ret.get("orderId").cloned().unwrap_or(Value::Null),
                "receivedUnits": received_units,
                "damagedUnits": damaged_units,
            });
            Ok(r)
        }
    }
}

// ---------------------------------------------------------- dispatch

fn batch_wrap(
    identifier: &str,
    results: Vec<Value>,
    succeeded: i64,
    failed: i64,
    title: String,
    ok_message: String,
    fail_message: String,
) -> Value {
    let status = if failed == 0 {
        "success"
    } else if succeeded == 0 {
        "error"
    } else {
        "warning"
    };
    let mut r = result(
        status,
        identifier,
        title,
        if failed == 0 {
            ok_message
        } else {
            fail_message
        },
    );
    r["details"] = json!({"results": results, "succeeded": succeeded, "failed": failed});
    r
}

pub(super) async fn execute(
    s: &ScannerState,
    t: Uuid,
    ctx: &Ctx,
    user: &User,
    p: &ScanParams,
    _actor: &Actor,
) -> Result<Value, ApiError> {
    match p.purpose.as_str() {
        "DISPATCH_HANDED_OVER" => {
            if !p.dispatch_ids.is_empty() {
                let mut results = Vec::new();
                let (mut succeeded, mut failed) = (0i64, 0i64);
                for id in &p.dispatch_ids {
                    let mut res = handed_over_one(s, t, ctx, user, &p.identifier, Some(id)).await?;
                    if matches!(gs(&res, "status"), Some("success" | "duplicate")) {
                        succeeded += 1;
                    } else {
                        failed += 1;
                    }
                    if let Value::Object(ref mut o) = res {
                        o.insert("dispatchId".into(), json!(id));
                    }
                    results.push(res);
                }
                return Ok(batch_wrap(
                    &p.identifier,
                    results,
                    succeeded,
                    failed,
                    format!("Batch — {succeeded} handed over, {failed} failed"),
                    format!("All {succeeded} dispatches handed over (stock deduction idempotent)."),
                    format!("{succeeded} succeeded, {failed} not eligible (see details)."),
                ));
            }
            handed_over_one(s, t, ctx, user, &p.identifier, p.dispatch_id.as_deref()).await
        }
        "DISPATCH_RETURN" => {
            if !p.dispatch_ids.is_empty() {
                let mut results = Vec::new();
                let (mut succeeded, mut failed) = (0i64, 0i64);
                for id in &p.dispatch_ids {
                    // Node batch recursion drops items (per-dispatch
                    // damage is single-mode only).
                    let single = ScanParams {
                        purpose: p.purpose.clone(),
                        identifier: p.identifier.clone(),
                        ..Default::default()
                    };
                    let mut res = dispatch_return_one(s, t, ctx, user, &single, id).await?;
                    if matches!(gs(&res, "status"), Some("success" | "duplicate")) {
                        succeeded += 1;
                    } else {
                        failed += 1;
                    }
                    if let Value::Object(ref mut o) = res {
                        o.insert("dispatchId".into(), json!(id));
                    }
                    results.push(res);
                }
                return Ok(batch_wrap(
                    &p.identifier,
                    results,
                    succeeded,
                    failed,
                    format!("Batch — {succeeded} returned, {failed} failed"),
                    format!("All {succeeded} dispatches finalized (stock restoration idempotent)."),
                    format!("{succeeded} succeeded, {failed} rejected (see details)."),
                ));
            }
            let Some(dispatch_id) = &p.dispatch_id else {
                return Ok(result(
                    "error",
                    &p.identifier,
                    "Select a dispatch".into(),
                    "Multiple dispatches are linked to this order. Select the dispatch to continue."
                        .into(),
                ));
            };
            dispatch_return_one(s, t, ctx, user, p, dispatch_id).await
        }
        "ORDER_STATUS" => order_status(s, t, ctx, p).await,
        "STICKER_PRINT" => {
            let outcome = generic_resolve(s, t, &p.identifier).await?;
            let order = outcome.get("order").filter(|o| !o.is_null());
            let Some(order) = order else {
                return Ok(result(
                    "error",
                    &p.identifier,
                    "Order not found".into(),
                    gs(&outcome, "message")
                        .unwrap_or("No order found for this identifier.")
                        .to_string(),
                ));
            };
            let order_id = gs(order, "id").unwrap_or_default();
            let mut r = result(
                "success",
                &p.identifier,
                format!(
                    "{} — Sticker Print",
                    gs(order, "displayId").unwrap_or_default()
                ),
                "Sticker label ready to print.".into(),
            );
            r["details"] = json!({"orderId": order_id,
                "printUrl": format!("/admin/op/print/sticker/{order_id}")});
            Ok(r)
        }
        "RETURN_RECEIVE" => return_receive(s, t, ctx, user, p).await,
        _ => Ok(result(
            "error",
            &p.identifier,
            "Unknown scan purpose".into(),
            format!("Unknown scan purpose \"{}\".", p.purpose),
        )),
    }
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]
mod tests {
    use super::*;

    #[test]
    fn err_message_shapes() {
        assert_eq!(err_message(&json!("boom")), "boom");
        assert_eq!(err_message(&json!(["a", "b"])), "a, b");
    }

    #[test]
    fn batch_status_rollup() {
        let r = batch_wrap("X", vec![], 2, 1, "t".into(), "ok".into(), "partial".into());
        assert_eq!(r["status"], "warning");
        assert_eq!(r["message"], "partial");
        let r = batch_wrap("X", vec![], 0, 2, "t".into(), "ok".into(), "bad".into());
        assert_eq!(r["status"], "error");
    }
}
