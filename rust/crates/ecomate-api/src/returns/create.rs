//! Returns create + guarded restore core.
//! Port of Node `returns-drizzle.repository.ts` createReturnInTx
//! (standalone create + exchange Return(EXCHANGE) leg share it) and
//! `return-guard.ts` restoreStockForReturnTx. `pub(crate)` so the
//! exchange cascade can join the same transaction.

use std::collections::HashMap;
use std::str::FromStr;

use ecomate_core::error::HttpError;
use rust_decimal::{Decimal, RoundingStrategy};
use serde_json::{Value, json};
use sqlx::PgConnection;
use uuid::Uuid;

use super::repo::RETURN_JSON;
use super::stock_core as core;
use core::{CoreResult, ReturnItem};

pub(crate) struct CreateReturnInput {
    pub order_id: String,
    pub typ: String,
    /// Raw items JSON (shape-validated inside, Node order).
    pub items: Value,
    pub reason: Option<String>,
    pub source: Option<String>,
    pub courier: Option<String>,
    pub courier_return_id: Option<String>,
    pub courier_status: Option<String>,
    pub exchange_order_id: Option<String>,
    pub shipping_adjustment: Decimal,
    pub discount_adjustment: Decimal,
    pub mark_original_delivered: Option<bool>,
    pub performed_by: Option<String>,
}

pub(crate) struct CreateReturnOutcome {
    pub ret: Value,
    #[allow(dead_code)]
    pub display_id: String,
    #[allow(dead_code)]
    pub marked_delivered: Option<bool>,
}

fn round_money(v: Decimal) -> Decimal {
    v.round_dp_with_strategy(2, RoundingStrategy::MidpointAwayFromZero)
}
fn fmt_money(v: Decimal) -> String {
    round_money(v).normalize().to_string()
}
fn dec(s: &str) -> CoreResult<Decimal> {
    Decimal::from_str(s).map_err(|_| HttpError::internal())
}
fn num_json(v: Decimal) -> Value {
    v.normalize()
        .to_string()
        .parse::<f64>()
        .map(|n| json!(n))
        .unwrap_or(Value::Null)
}

const ELIGIBLE: [&str; 3] = ["Shipping", "Partial", "Delivered"];

/// createReturnInTx: guards in Node order, exact-decimal adjustments,
/// mark-original-delivered decision, Return insert, order update,
/// timeline append — all in the caller's transaction.
pub(crate) async fn create_return_in_tx(
    conn: &mut PgConnection,
    t: Uuid,
    input: &CreateReturnInput,
) -> CoreResult<CreateReturnOutcome> {
    let shipping_adjustment = input.shipping_adjustment;
    let discount_adjustment = input.discount_adjustment;
    let has_adjustments = !shipping_adjustment.is_zero() || !discount_adjustment.is_zero();

    #[allow(clippy::type_complexity)]
    let order: Option<(
        String,
        Option<String>,
        Option<String>,
        bool,
        String,
        String,
        String,
        Option<String>,
        Option<String>,
    )> = sqlx::query_as(
        r#"SELECT o.id,o."displayId",o."statusId",o."trashedAt" IS NOT NULL,
                  o.subtotal::text,o."shippingCharge"::text,o.discount::text,
                  o."discountType",s.name
           FROM "Order" o
           LEFT JOIN "OrderStatus" s ON s.id=o."statusId" AND s.tenant_id=$1::uuid
           WHERE o.tenant_id=$1::uuid AND o.id=$2 FOR UPDATE OF o"#,
    )
    .bind(t)
    .bind(&input.order_id)
    .fetch_optional(&mut *conn)
    .await
    .map_err(core::db_err)?;
    let Some((
        _order_id,
        _order_display,
        status_id,
        trashed,
        subtotal_s,
        shipping_s,
        discount_s,
        discount_type,
        status_name,
    )) = order
    else {
        return Err(core::not_found(format!(
            "Order not found: {}",
            input.order_id
        )));
    };
    if trashed {
        return Err(core::not_found(format!(
            "Order not found: {}",
            input.order_id
        )));
    }
    if !matches!(input.typ.as_str(), "FULL" | "PARTIAL" | "EXCHANGE") {
        return Err(core::bad(format!("Invalid return type: {}", input.typ)));
    }
    let source = input.source.clone().unwrap_or_else(|| "STAFF".into());
    if !matches!(source.as_str(), "STAFF" | "COURIER" | "EXCHANGE") {
        return Err(core::bad(format!(
            "Invalid return source: {}",
            input.source.as_deref().unwrap_or_default()
        )));
    }
    let raw_items: Vec<Value> = input.items.as_array().cloned().unwrap_or_default();
    if source != "COURIER" {
        // assertNoManualLines([], rawItems)
        for req in &raw_items {
            if req.get("isManual").and_then(Value::as_bool) == Some(true) {
                return Err(core::bad("Manual items cannot be returned or exchanged."));
            }
        }
    }
    let items = core::validate_items_shape(&input.items)?;

    #[allow(clippy::type_complexity)]
    let order_items: Vec<(
        i64,
        Option<String>,
        Option<String>,
        Value,
        bool,
        Option<String>,
        Option<String>,
    )> = sqlx::query_as(
        r#"SELECT oi.quantity,oi."productId",oi."variantId",
                  COALESCE(oi.customization,'null'::jsonb),oi."isManual",
                  oi."manualName",p.name
           FROM "OrderItem" oi
           LEFT JOIN "Product" p ON p.id=oi."productId" AND p.tenant_id=$1::uuid
           WHERE oi.tenant_id=$1::uuid AND oi."orderId"=$2
           ORDER BY oi.id ASC"#,
    )
    .bind(t)
    .bind(&input.order_id)
    .fetch_all(&mut *conn)
    .await
    .map_err(core::db_err)?;
    if source != "COURIER" {
        // assertNoCustomizedLines
        let mut customized: HashMap<(String, String), String> = HashMap::new();
        for (_, pid, vid, customization, _, _, pname) in &order_items {
            let Some(pid) = pid else { continue };
            if !core::has_customization(customization) {
                continue;
            }
            customized.insert(
                (pid.clone(), vid.clone().unwrap_or_default()),
                pname.clone().unwrap_or_else(|| pid.clone()),
            );
        }
        for req in &items {
            if let Some(name) = customized.get(&req.key()) {
                return Err(core::bad(format!(
                    "\"{name}\" is a customized product and cannot be returned or exchanged."
                )));
            }
        }
        // assertNoManualLines(orderItems, items)
        for req in &raw_items {
            if req.get("isManual").and_then(Value::as_bool) == Some(true) {
                return Err(core::bad("Manual items cannot be returned or exchanged."));
            }
        }
        let manual_names: Vec<String> = order_items
            .iter()
            .filter(|i| i.4)
            .filter_map(|i| i.5.as_ref().map(|n| n.trim().to_lowercase()))
            .collect();
        if !manual_names.is_empty() {
            for req in &raw_items {
                if let Some(name) = req.get("manualName").and_then(Value::as_str)
                    && manual_names.contains(&name.trim().to_lowercase())
                {
                    return Err(core::bad(format!(
                        "\"{name}\" is a manual item and cannot be returned or exchanged."
                    )));
                }
            }
        }
    }

    // assertReturnEligible (EXCHANGE skips overlap + status gate).
    if input.typ != "EXCHANGE" {
        if !status_name
            .as_deref()
            .is_some_and(|s| ELIGIBLE.contains(&s))
        {
            return Err(core::bad(format!(
                "Order is not eligible for return (current: {}). Returns can only be created from {}.",
                status_name.as_deref().unwrap_or("unknown"),
                ELIGIBLE.join(", ")
            )));
        }
        let active: Vec<(String, Option<String>, String, Value)> = sqlx::query_as(
            r#"SELECT r.id,r."displayId",r.type::text,r.items FROM "Return" r
               WHERE r.tenant_id=$1::uuid AND r."orderId"=$2
                 AND r.status::text<>'CLOSED'
               ORDER BY r."createdAt" DESC, r.id ASC"#,
        )
        .bind(t)
        .bind(&input.order_id)
        .fetch_all(&mut *conn)
        .await
        .map_err(core::db_err)?;
        if input.typ == "FULL" && !active.is_empty() {
            let first = &active[0];
            return Err(core::bad(format!(
                "Order already has an active return {}; close or cancel it first.",
                first.1.clone().unwrap_or_else(|| first.0.clone())
            )));
        }
        if input.typ == "PARTIAL" {
            if let Some(full) = active.iter().find(|r| r.2 == "FULL") {
                return Err(core::bad(format!(
                    "Order already has an active return {}; close or cancel it first.",
                    full.1.clone().unwrap_or_else(|| full.0.clone())
                )));
            }
            if items.is_empty() {
                return Err(core::bad("Select at least one product to return."));
            }
            let mut ordered_qty: HashMap<(String, String), i64> = HashMap::new();
            for (qty, pid, vid, ..) in &order_items {
                if let Some(pid) = pid {
                    *ordered_qty
                        .entry((pid.clone(), vid.clone().unwrap_or_default()))
                        .or_default() += qty;
                }
            }
            let mut returned_qty: HashMap<(String, String), i64> = HashMap::new();
            for (_, _, _, row_items) in &active {
                if let Some(arr) = row_items.as_array() {
                    for it in arr {
                        let Some(pid) = it.get("productId").and_then(Value::as_str) else {
                            continue;
                        };
                        let key = (
                            pid.to_string(),
                            it.get("variantId")
                                .and_then(Value::as_str)
                                .unwrap_or_default()
                                .to_string(),
                        );
                        let qty = it
                            .get("quantity")
                            .and_then(Value::as_f64)
                            .unwrap_or(0.0)
                            .floor() as i64;
                        *returned_qty.entry(key).or_default() += qty.max(0);
                    }
                }
            }
            let fully_returned = !ordered_qty.is_empty()
                && ordered_qty
                    .iter()
                    .all(|(k, ordered)| returned_qty.get(k).copied().unwrap_or(0) >= *ordered);
            if fully_returned {
                return Err(core::bad("Nothing left to return."));
            }
            let product_ids: Vec<String> = items.iter().map(|i| i.product_id.clone()).collect();
            let name_rows: Vec<(String, Option<String>)> = sqlx::query_as(
                r#"SELECT id,name FROM "Product"
                   WHERE tenant_id=$1::uuid AND id=ANY($2::text[])"#,
            )
            .bind(t)
            .bind(&product_ids)
            .fetch_all(&mut *conn)
            .await
            .map_err(core::db_err)?;
            let names: HashMap<String, String> = name_rows
                .into_iter()
                .map(|(id, name)| {
                    let label = name.unwrap_or_else(|| id.clone());
                    (id, label)
                })
                .collect();
            for it in &items {
                let key = it.key();
                let left = ordered_qty.get(&key).copied().unwrap_or(0)
                    - returned_qty.get(&key).copied().unwrap_or(0);
                if it.quantity > left {
                    return Err(core::bad(format!(
                        "Only {} left to return for {}.",
                        left.max(0),
                        names
                            .get(&it.product_id)
                            .cloned()
                            .unwrap_or_else(|| it.product_id.clone())
                    )));
                }
            }
        }
    }

    // 60s duplicate guard (DB-clock window, canonical item compare).
    let recent: Vec<(String, Option<String>, String, Value)> = sqlx::query_as(
        r#"SELECT r.id,r."displayId",r.type::text,r.items FROM "Return" r
           WHERE r.tenant_id=$1::uuid AND r."orderId"=$2 AND r.type::text=$3
             AND r."createdAt" >= (now() AT TIME ZONE 'UTC') - INTERVAL '60 seconds'
           ORDER BY r."createdAt" DESC, r.id ASC"#,
    )
    .bind(t)
    .bind(&input.order_id)
    .bind(&input.typ)
    .fetch_all(&mut *conn)
    .await
    .map_err(core::db_err)?;
    let wanted = canonical_lines(&items);
    for (id, display, _typ, row_items) in &recent {
        let row_lines: Vec<(String, Option<String>, i64)> = row_items
            .as_array()
            .map(|arr| {
                arr.iter()
                    .filter_map(|it| {
                        Some((
                            it.get("productId")?.as_str()?.to_string(),
                            it.get("variantId")
                                .and_then(Value::as_str)
                                .map(str::to_string),
                            it.get("quantity").and_then(Value::as_f64).unwrap_or(0.0) as i64,
                        ))
                    })
                    .collect()
            })
            .unwrap_or_default();
        if canonical_raw(row_lines) == wanted {
            return Err(core::conflict(format!(
                "Duplicate return request — {} with the same items was created less than a minute ago.",
                display.clone().unwrap_or_else(|| id.clone())
            )));
        }
    }

    let display_id = core::mint_return_display_id(conn, t).await?;

    // Exact-money partial adjustments.
    struct Adjustment {
        new_shipping: Decimal,
        new_discount: Decimal,
        new_total: Decimal,
        entries: Vec<Value>,
    }
    let signed_fmt = |n: Decimal| -> String {
        if n > Decimal::ZERO {
            format!("+{}", fmt_money(n))
        } else {
            fmt_money(n)
        }
    };
    let adjustment: Option<Adjustment> = if has_adjustments {
        if input.typ != "PARTIAL" {
            return Err(core::bad(
                "Billing adjustments are only supported on partial returns.",
            ));
        }
        let shipping = dec(&shipping_s)?;
        let discount = dec(&discount_s)?;
        let subtotal = dec(&subtotal_s)?;
        let is_percentage = discount_type.as_deref() == Some("percentage");
        let new_shipping = round_money(shipping + shipping_adjustment);
        let new_discount = round_money(discount + discount_adjustment);
        if new_shipping < Decimal::ZERO {
            return Err(core::bad(format!(
                "Shipping charge cannot go below 0 — currently {}, adjustment {} leaves {}.",
                fmt_money(shipping),
                signed_fmt(shipping_adjustment),
                fmt_money(new_shipping)
            )));
        }
        if new_discount < Decimal::ZERO {
            return Err(core::bad(format!(
                "Discount cannot go below 0 — currently {}, adjustment {} leaves {}.",
                fmt_money(discount),
                signed_fmt(discount_adjustment),
                fmt_money(new_discount)
            )));
        }
        let effective_discount = if is_percentage {
            subtotal * new_discount / Decimal::from(100)
        } else {
            new_discount
        };
        let raw_total = subtotal + new_shipping - effective_discount;
        if raw_total < Decimal::ZERO {
            return Err(core::bad(format!(
                "Order total cannot go negative — subtotal {} + shipping {} − discount {} = {}. Reduce the adjustments and try again.",
                fmt_money(subtotal),
                fmt_money(new_shipping),
                fmt_money(effective_discount),
                fmt_money(raw_total)
            )));
        }
        let by = input.performed_by.clone().unwrap_or_else(|| "staff".into());
        let timestamp = core::now_iso();
        let mut entries = Vec::new();
        if !shipping_adjustment.is_zero() {
            entries.push(json!({
                "type": "shipping", "visibility": "public", "timestamp": timestamp,
                "oldValue": num_json(shipping), "newValue": num_json(new_shipping),
                "note": format!("Shipping charge {} by {by} during partial return {display_id}",
                                signed_fmt(shipping_adjustment)),
                "performedBy": by,
            }));
        }
        if !discount_adjustment.is_zero() {
            let mut entry = json!({
                "type": "discount", "visibility": "public", "timestamp": timestamp,
                "oldValue": num_json(discount), "newValue": num_json(new_discount),
                "note": format!("Discount {} by {by} during partial return {display_id}",
                                signed_fmt(discount_adjustment)),
                "performedBy": by,
            });
            if is_percentage {
                entry["discountType"] = json!("percentage");
            }
            entries.push(entry);
        }
        Some(Adjustment {
            new_shipping,
            new_discount,
            new_total: round_money(raw_total),
            entries,
        })
    } else {
        None
    };

    // Mark-original-delivered decision.
    struct Decision {
        entry: Value,
        status_id: Option<String>,
        marked_delivered: bool,
    }
    let decision: Option<Decision> = if input.mark_original_delivered.is_some()
        && input.typ != "PARTIAL"
    {
        return Err(core::bad(
            "Marking the original order as delivered is only supported on partial returns.",
        ));
    } else if input.typ == "PARTIAL" {
        let by = input.performed_by.clone().unwrap_or_else(|| "staff".into());
        let timestamp = core::now_iso();
        let order_units: i64 = order_items.iter().filter(|i| !i.4).map(|i| i.0).sum();
        let return_units: i64 = raw_items
            .iter()
            .map(|i| i.get("quantity").and_then(Value::as_f64).unwrap_or(0.0) as i64)
            .sum();
        let covers_every = order_units > 0 && return_units >= order_units;
        if covers_every {
            if input.mark_original_delivered == Some(true) {
                return Err(core::bad(
                    "This return covers all items — it cannot mark the original order as Delivered.",
                ));
            }
            Some(Decision {
                marked_delivered: false,
                status_id: None,
                entry: json!({
                    "type": "status", "visibility": "public", "timestamp": timestamp,
                    "note": format!("Delivered-marking skipped — this return covers all items (partial return {display_id} by {by})"),
                    "performedBy": by,
                }),
            })
        } else if !input.mark_original_delivered.unwrap_or(true) {
            Some(Decision {
                marked_delivered: false,
                status_id: None,
                entry: json!({
                    "type": "status", "visibility": "public", "timestamp": timestamp,
                    "note": format!("Order left for courier status updates on partial return {display_id} by {by}"),
                    "performedBy": by,
                }),
            })
        } else {
            let delivered: Option<(String,)> = sqlx::query_as(
                r#"SELECT id FROM "OrderStatus"
                   WHERE tenant_id=$1::uuid AND name='Delivered'
                   ORDER BY id ASC LIMIT 1"#,
            )
            .bind(t)
            .fetch_optional(&mut *conn)
            .await
            .map_err(core::db_err)?;
            let Some((delivered_id,)) = delivered else {
                return Err(core::bad("Order status configuration is incomplete"));
            };
            Some(Decision {
                marked_delivered: true,
                status_id: if status_id.as_deref() != Some(delivered_id.as_str()) {
                    Some(delivered_id)
                } else {
                    None
                },
                entry: json!({
                    "type": "status", "visibility": "public", "timestamp": timestamp,
                    "oldValue": status_name, "newValue": "Delivered",
                    "note": format!("Original order marked Delivered on partial return {display_id} by {by}"),
                    "performedBy": by,
                }),
            })
        }
    } else {
        None
    };

    let items_json = Value::Array(items.iter().map(ReturnItem::to_json).collect()).to_string();
    let sql = format!(
        r#"INSERT INTO "Return" AS r (tenant_id,id,"orderId","displayId",type,status,
             items,reason,source,courier,"createdBy","courierReturnId",
             "courierStatus","exchangeOrderId","stockReconciled",
             "createdAt","updatedAt")
           VALUES ($1::uuid,gen_random_uuid()::text,$2,$3,$4::"ReturnType",
                   'REQUESTED'::"ReturnStatus",$5::jsonb,$6,$7::"ReturnSource",
                   $8,$9,$10,$11,$12,false,
                   (now() AT TIME ZONE 'UTC'),(now() AT TIME ZONE 'UTC'))
           RETURNING {RETURN_JSON} AS j"#
    );
    let (ret,): (Value,) = sqlx::query_as(sqlx::AssertSqlSafe(sql.as_str()))
        .bind(t)
        .bind(&input.order_id)
        .bind(&display_id)
        .bind(&input.typ)
        .bind(&items_json)
        .bind(&input.reason)
        .bind(&source)
        .bind(&input.courier)
        .bind(&input.performed_by)
        .bind(&input.courier_return_id)
        .bind(&input.courier_status)
        .bind(&input.exchange_order_id)
        .fetch_one(&mut *conn)
        .await
        .map_err(core::db_err)?;

    if adjustment.is_some() || decision.as_ref().is_some_and(|d| d.status_id.is_some()) {
        sqlx::query(
            r#"UPDATE "Order" AS o SET
                 "shippingCharge"=CASE WHEN $3::text IS NULL THEN o."shippingCharge"
                                       ELSE $3::numeric END,
                 discount=CASE WHEN $4::text IS NULL THEN o.discount
                               ELSE $4::numeric END,
                 total=CASE WHEN $5::text IS NULL THEN o.total
                            ELSE $5::numeric END,
                 "statusId"=CASE WHEN $6::text IS NULL THEN o."statusId"
                                 ELSE $6 END,
                 "updatedAt"=(now() AT TIME ZONE 'UTC')
               WHERE o.tenant_id=$1::uuid AND o.id=$2"#,
        )
        .bind(t)
        .bind(&input.order_id)
        .bind(
            adjustment
                .as_ref()
                .map(|a| a.new_shipping.normalize().to_string()),
        )
        .bind(
            adjustment
                .as_ref()
                .map(|a| a.new_discount.normalize().to_string()),
        )
        .bind(
            adjustment
                .as_ref()
                .map(|a| a.new_total.normalize().to_string()),
        )
        .bind(decision.as_ref().and_then(|d| d.status_id.clone()))
        .execute(&mut *conn)
        .await
        .map_err(core::db_err)?;
    }
    let mut timeline_entries: Vec<Value> = Vec::new();
    if let Some(adj) = &adjustment {
        timeline_entries.extend(adj.entries.iter().cloned());
    }
    if let Some(dec) = &decision {
        timeline_entries.push(dec.entry.clone());
    }
    if !timeline_entries.is_empty() {
        core::append_timeline(conn, t, &input.order_id, &timeline_entries).await?;
    }
    Ok(CreateReturnOutcome {
        ret,
        display_id,
        marked_delivered: decision.map(|d| d.marked_delivered),
    })
}

fn canonical_lines(items: &[ReturnItem]) -> Vec<(String, Option<String>, i64)> {
    canonical_raw(
        items
            .iter()
            .map(|i| (i.product_id.clone(), i.variant_id.clone(), i.quantity))
            .collect(),
    )
}
fn canonical_raw(
    mut lines: Vec<(String, Option<String>, i64)>,
) -> Vec<(String, Option<String>, i64)> {
    lines.sort_by(|a, b| {
        a.0.cmp(&b.0).then_with(|| {
            a.1.clone()
                .unwrap_or_default()
                .cmp(&b.1.clone().unwrap_or_default())
        })
    });
    lines
}

// ------------------------------------------------- guarded restore core

/// restoreStockForReturnTx: RECEIVED transition + item-level restore +
/// RESTOCKED/stockReconciled in the caller's transaction; physical
/// shortfall leaves RECEIVED + unreconciled (retryable) with a timeline
/// note. Returns the final Return row JSON.
pub(crate) async fn restore_stock_for_return_tx(
    conn: &mut PgConnection,
    t: Uuid,
    return_id: &str,
    items: Option<Vec<ReturnItem>>,
    performed_by: Option<&str>,
    received_by_id: Option<&str>,
) -> CoreResult<Value> {
    let sql = format!(
        r#"SELECT {RETURN_JSON} AS j FROM "Return" r
           WHERE r.tenant_id=$1::uuid AND r.id=$2 FOR UPDATE"#
    );
    let row: Option<(Value,)> = sqlx::query_as(sqlx::AssertSqlSafe(sql.as_str()))
        .bind(t)
        .bind(return_id)
        .fetch_optional(&mut *conn)
        .await
        .map_err(core::db_err)?;
    let Some((ret,)) = row else {
        return Err(core::not_found(format!("Return not found: {return_id}")));
    };
    let status = ret["status"].as_str().unwrap_or_default().to_string();
    if status == "CLOSED" {
        return Err(core::bad("Return is CLOSED — cannot restock"));
    }
    if ret["stockReconciled"].as_bool() == Some(true) || status == "RESTOCKED" {
        return Ok(ret);
    }
    let effective_items = match items {
        Some(items) => items,
        None => core::validate_items_shape(&ret["items"])?,
    };
    if effective_items.is_empty() {
        return Err(core::bad(
            "Return item quantities are unknown — provide items (the courier never reports the split)",
        ));
    }
    let order_id = ret["orderId"].as_str().unwrap_or_default().to_string();
    let display_id = ret["displayId"].as_str().unwrap_or(return_id).to_string();
    let received_at = ret["receivedAt"].as_str().map(str::to_string);

    // Freeze warehouse per line from the original order lines.
    #[allow(clippy::type_complexity)]
    let order_lines: Vec<(
        Option<String>,
        Option<String>,
        Option<String>,
        Option<String>,
    )> = sqlx::query_as(
        r#"SELECT i."productId",i."variantId",i."sourceWarehouseId",p."warehouseId"
               FROM "OrderItem" i
               LEFT JOIN "Product" p ON p.id=i."productId" AND p.tenant_id=$1::uuid
               WHERE i.tenant_id=$1::uuid AND i."orderId"=$2
               ORDER BY i.id ASC"#,
    )
    .bind(t)
    .bind(&order_id)
    .fetch_all(&mut *conn)
    .await
    .map_err(core::db_err)?;
    let mut warehouse_by_key: HashMap<(String, String), String> = HashMap::new();
    for (pid, vid, source_wh, product_wh) in order_lines {
        let Some(pid) = pid else { continue };
        if let Some(wh) = source_wh.or(product_wh) {
            warehouse_by_key
                .entry((pid, vid.unwrap_or_default()))
                .or_insert(wh);
        }
    }
    let received_iso = received_at.clone().unwrap_or_else(core::now_iso);
    let received_items: Vec<ReturnItem> = effective_items
        .into_iter()
        .map(|mut item| {
            if item.warehouse_id.is_none() {
                item.warehouse_id = warehouse_by_key.get(&item.key()).cloned();
            }
            let damaged = item.damaged_quantity.clamp(0, item.quantity);
            item.damaged_quantity = damaged;
            if damaged > 0 {
                let has_receive_log = item.damage_log.iter().any(|e| {
                    e.get("phase").and_then(Value::as_str) == Some("receive")
                        && e.get("qty").and_then(Value::as_i64) == Some(damaged)
                });
                if !has_receive_log {
                    item.damage_log.push(json!({
                        "qty": damaged, "at": received_iso, "phase": "receive",
                        "by": performed_by,
                    }));
                }
            }
            item
        })
        .collect();
    let resolved_received_by = match received_by_id {
        Some(id) => Some(id.to_string()),
        None => core::resolve_received_by_id(conn, t, performed_by).await?,
    };
    if status != "RECEIVED" {
        sqlx::query(
            r#"UPDATE "Return" AS r SET status='RECEIVED'::"ReturnStatus",
                 "receivedAt"=COALESCE(r."receivedAt",(now() AT TIME ZONE 'UTC')),
                 "receivedById"=$3,"updatedAt"=(now() AT TIME ZONE 'UTC')
               WHERE r.tenant_id=$1::uuid AND r.id=$2"#,
        )
        .bind(t)
        .bind(return_id)
        .bind(&resolved_received_by)
        .execute(&mut *conn)
        .await
        .map_err(core::db_err)?;
    }
    let outcome = core::restore_for_return_items(
        conn,
        t,
        &order_id,
        &received_items,
        return_id,
        performed_by,
    )
    .await?;
    let unrestored_qty: i64 = outcome.unrestored.iter().map(|u| u.2.max(0)).sum();
    let items_json =
        Value::Array(received_items.iter().map(ReturnItem::to_json).collect()).to_string();
    if unrestored_qty > 0 {
        let detail = outcome
            .unrestored
            .iter()
            .map(|(pid, vid, qty)| match vid {
                Some(v) => format!("{qty} × {pid} ({v})"),
                None => format!("{qty} × {pid}"),
            })
            .collect::<Vec<_>>()
            .join(", ");
        tracing::warn!(
            return_id,
            unrestored_qty,
            detail,
            "received units could NOT be restored — left RECEIVED unreconciled"
        );
        // Timeline note is visibility, not settlement: never fail receive.
        let entry = json!({
            "type": "return-stock-shortfall", "visibility": "private",
            "timestamp": core::now_iso(),
            "note": format!(
                "Return {display_id} was received, but {unrestored_qty} unit(s) could not be restored to physical stock ({detail}). The return stays RECEIVED (not restocked) — retry receiving it after the stock data is fixed."
            ),
            "performedBy": performed_by,
        });
        // Savepoint so a failed note cannot poison the receive tx.
        let _ = sqlx::query("SAVEPOINT shortfall_note")
            .execute(&mut *conn)
            .await;
        if let Err(e) = core::append_timeline(conn, t, &order_id, &[entry]).await {
            tracing::warn!(error = %e.message, "shortfall timeline note failed");
            let _ = sqlx::query("ROLLBACK TO SAVEPOINT shortfall_note")
                .execute(&mut *conn)
                .await;
        }
        let _ = sqlx::query("RELEASE SAVEPOINT shortfall_note")
            .execute(&mut *conn)
            .await;
        let sql = format!(
            r#"UPDATE "Return" AS r SET status='RECEIVED'::"ReturnStatus",
                 items=$3::jsonb,
                 "receivedAt"=COALESCE(r."receivedAt",(now() AT TIME ZONE 'UTC')),
                 "receivedById"=$4,"updatedAt"=(now() AT TIME ZONE 'UTC')
               WHERE r.tenant_id=$1::uuid AND r.id=$2
               RETURNING {RETURN_JSON} AS j"#
        );
        let (row,): (Value,) = sqlx::query_as(sqlx::AssertSqlSafe(sql.as_str()))
            .bind(t)
            .bind(return_id)
            .bind(&items_json)
            .bind(&resolved_received_by)
            .fetch_one(&mut *conn)
            .await
            .map_err(core::db_err)?;
        return Ok(row);
    }
    let sql = format!(
        r#"UPDATE "Return" AS r SET status='RESTOCKED'::"ReturnStatus",
             items=$3::jsonb,"stockReconciled"=true,
             "stockReconciledAt"=(now() AT TIME ZONE 'UTC'),
             "receivedAt"=COALESCE(r."receivedAt",(now() AT TIME ZONE 'UTC')),
             "receivedById"=$4,"updatedAt"=(now() AT TIME ZONE 'UTC')
           WHERE r.tenant_id=$1::uuid AND r.id=$2
           RETURNING {RETURN_JSON} AS j"#
    );
    let (row,): (Value,) = sqlx::query_as(sqlx::AssertSqlSafe(sql.as_str()))
        .bind(t)
        .bind(return_id)
        .bind(&items_json)
        .bind(&resolved_received_by)
        .fetch_one(&mut *conn)
        .await
        .map_err(core::db_err)?;
    Ok(row)
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]
mod tests {
    use super::*;

    #[test]
    fn canonical_lines_sort() {
        let items = vec![
            ReturnItem {
                product_id: "b".into(),
                variant_id: None,
                quantity: 1,
                damaged_quantity: 0,
                damage_log: vec![],
                warehouse_id: None,
            },
            ReturnItem {
                product_id: "a".into(),
                variant_id: Some("v".into()),
                quantity: 2,
                damaged_quantity: 0,
                damage_log: vec![],
                warehouse_id: None,
            },
        ];
        let lines = canonical_lines(&items);
        assert_eq!(lines[0].0, "a");
        assert_eq!(lines[1].0, "b");
    }

    #[test]
    fn money_fmt() {
        assert_eq!(fmt_money(Decimal::from_str("300.00").unwrap()), "300");
        assert_eq!(fmt_money(Decimal::from_str("300.005").unwrap()), "300.01");
        assert_eq!(fmt_money(Decimal::from_str("-1.5").unwrap()), "-1.5");
    }
}
