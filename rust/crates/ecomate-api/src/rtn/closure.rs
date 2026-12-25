//! RTN mutation closures. Ports Node `rtn-owning-drizzle.repository.ts`
//! (`rtn.create`, `rtn.finalize-full-return`) and the partial-finalize
//! leg of `rtn.service.ts` + `stock/cancel-return-stock.service.ts`
//! `restoreForReturnOrder` (packet30-A SQL twin semantics).
//!
//! Damage items: the RTN controller never passes a body, but the
//! scanner DISPATCH_RETURN purpose does — `buildDamageMap` /
//! `persistDispatchDamage` ported for that leg (damage map empty
//! on the plain HTTP path). Post-commit
//! legs (WS `order.status_changed`, analytics/product cache invalidation,
//! inventory publish) are resilient/log-only in Node and not reproduced —
//! named gap, logged by handlers.
use super::dto::{ApiError, derive_rtn_display_id};
use crate::returns::stock_core as core;
use ecomate_core::error::HttpError;
use rust_decimal::{Decimal, RoundingStrategy};
use serde_json::{Value, json};
use sqlx::PgConnection;
use std::collections::HashMap;
use std::str::FromStr;
use uuid::Uuid;

const NOW: &str = "(now() AT TIME ZONE 'UTC')";

fn bad(m: impl Into<String>) -> ApiError {
    ApiError::bad(m)
}
fn db_err(e: sqlx::Error) -> ApiError {
    ApiError(core::db_err(e))
}
fn core_err(e: HttpError) -> ApiError {
    ApiError(e)
}
fn dec(s: &str) -> Decimal {
    Decimal::from_str(s).unwrap_or(Decimal::ZERO)
}
/// DTO f64 via JS `String(n)` shortest form, exact from there.
fn exact_num(n: f64) -> Decimal {
    Decimal::from_str(&format!("{n}")).unwrap_or(Decimal::ZERO)
}
/// Node `persist`: roundMoney HALF_UP 2dp once, trailing zeros stripped.
fn persist(d: Decimal) -> String {
    d.round_dp_with_strategy(2, RoundingStrategy::MidpointAwayFromZero)
        .normalize()
        .to_string()
}
/// Node `Number(exact)` for timeline old/new values + note interpolation.
fn js_dec(d: Decimal) -> f64 {
    d.to_string().parse().unwrap_or(0.0)
}
fn config_incomplete() -> ApiError {
    ApiError(HttpError::new(
        500,
        "Order status configuration is incomplete",
    ))
}

async fn status_id(
    conn: &mut PgConnection,
    t: Uuid,
    name: &str,
) -> Result<Option<String>, ApiError> {
    let row: Option<(String,)> = sqlx::query_as(
        r#"SELECT id FROM "OrderStatus" WHERE tenant_id=$1::uuid AND name=$2 LIMIT 1"#,
    )
    .bind(t)
    .bind(name)
    .fetch_optional(&mut *conn)
    .await
    .map_err(db_err)?;
    Ok(row.map(|r| r.0))
}

// ------------------------------------------------------------------ create

pub(super) struct CreateInput {
    pub lines: Vec<(String, i64)>,
    pub reason: Option<String>,
    pub adjust_shipping: Option<f64>,
    pub adjust_discount: Option<f64>,
    pub adjust_discount_type: Option<String>,
    pub deliver_immediately: bool,
    pub actor_email: String,
}

struct OrigItem {
    id: String,
    product_id: Option<String>,
    variant_id: Option<String>,
    combo_id: Option<String>,
    combo_selection: Option<Value>,
    quantity: i64,
    price: String,
    source_warehouse_id: Option<String>,
    managed_reserved: bool,
    managed_deducted: bool,
    mode: Option<String>,
    manage_stock: Option<bool>,
    product_name: Option<String>,
}

/// Node `createFromPartial` whole tx. Returns the RTN order id.
/// Pre-tx gates already ran in the handler; every gate that Node
/// re-checks inside the tx is re-checked here under the row lock.
pub(super) async fn create_from_partial(
    conn: &mut PgConnection,
    t: Uuid,
    original_id: &str,
    input: &CreateInput,
) -> Result<String, ApiError> {
    #[allow(clippy::type_complexity)]
    let locked: Option<(
        String,
        Option<Value>,
        String,
        String,
        Option<String>,
        Value,
        Option<Value>,
        String,
    )> = sqlx::query_as(
        r#"SELECT o."displayId", o."trashedAt", o."shippingCharge"::text,
                  o.discount::text, o."discountType",
                  jsonb_build_object(
                    'customerEmail', o."customerEmail",
                    'customerPhone', o."customerPhone",
                    'customerFirstName', o."customerFirstName",
                    'customerLastName', o."customerLastName",
                    'customerCity', o."customerCity",
                    'customerState', o."customerState",
                    'customerZip', o."customerZip",
                    'customerCountry', o."customerCountry",
                    'guestName', o."guestName",
                    'guestPhone', o."guestPhone"),
                  o."shippingAddress", s.name
           FROM "Order" o
           JOIN "OrderStatus" s ON s.id=o."statusId" AND s.tenant_id=$1::uuid
           WHERE o.tenant_id=$1::uuid AND o.id=$2 FOR UPDATE OF o"#,
    )
    .bind(t)
    .bind(original_id)
    .fetch_optional(&mut *conn)
    .await
    .map_err(db_err)?;
    let Some((
        display_id,
        trashed_at,
        shipping_text,
        discount_text,
        discount_type,
        customer,
        shipping_address,
        status_name,
    )) = locked
    else {
        return Err(ApiError::not_found("Order not found"));
    };
    let cust = |k: &str| customer.get(k).and_then(|v| v.as_str()).map(str::to_string);
    let customer_email = cust("customerEmail");
    let customer_phone = cust("customerPhone");
    let customer_first = cust("customerFirstName");
    let customer_last = cust("customerLastName");
    let customer_city = cust("customerCity");
    let customer_state = cust("customerState");
    let customer_zip = cust("customerZip");
    let customer_country = cust("customerCountry");
    let guest_name = cust("guestName");
    let guest_phone = cust("guestPhone");
    if trashed_at.is_some() {
        return Err(ApiError::not_found("Order not found"));
    }
    if status_name != "Partial" {
        return Err(ApiError::conflict(
            "This order is no longer Partial — it may already have been resolved.",
        ));
    }
    let race: Option<(String,)> = sqlx::query_as(
        r#"SELECT "displayId" FROM "Order"
           WHERE tenant_id=$1::uuid AND "returnOfOrderId"=$2
             AND "returnedAt" IS NULL
           ORDER BY "createdAt" DESC, id DESC LIMIT 1"#,
    )
    .bind(t)
    .bind(original_id)
    .fetch_optional(&mut *conn)
    .await
    .map_err(db_err)?;
    if let Some((race_display,)) = race {
        return Err(ApiError::conflict(format!(
            "An open Return Order already exists for this order ({race_display})."
        )));
    }
    let return_pending = status_id(conn, t, "Return Pending").await?;
    let delivered = status_id(conn, t, "Delivered").await?;
    let (Some(return_pending), Some(delivered)) = (return_pending, delivered) else {
        return Err(config_incomplete());
    };

    #[allow(clippy::type_complexity)]
    let item_rows: Vec<(
        String,
        Option<String>,
        Option<String>,
        Option<String>,
        Option<Value>,
        i64,
        String,
        Option<String>,
        bool,
        bool,
        Option<String>,
        Option<bool>,
        Option<String>,
    )> = sqlx::query_as(
        r#"SELECT i.id, i."productId", i."variantId", i."comboId",
                  i."comboSelection", i.quantity, i.price::text,
                  i."sourceWarehouseId", i."managedStockReserved",
                  i."managedStockDeducted", p."availabilityMode"::text,
                  p."manageStock", p.name
           FROM "OrderItem" i
           LEFT JOIN "Product" p ON p.id=i."productId" AND p.tenant_id=$1::uuid
           WHERE i.tenant_id=$1::uuid AND i."orderId"=$2
           ORDER BY i."createdAt" ASC, i.id ASC"#,
    )
    .bind(t)
    .bind(original_id)
    .fetch_all(&mut *conn)
    .await
    .map_err(db_err)?;
    let items: Vec<OrigItem> = item_rows
        .into_iter()
        .map(
            |(
                id,
                product_id,
                variant_id,
                combo_id,
                combo_selection,
                quantity,
                price,
                source_warehouse_id,
                managed_reserved,
                managed_deducted,
                mode,
                manage_stock,
                product_name,
            )| OrigItem {
                id,
                product_id,
                variant_id,
                combo_id,
                combo_selection,
                quantity,
                price,
                source_warehouse_id,
                managed_reserved,
                managed_deducted,
                mode,
                manage_stock,
                product_name,
            },
        )
        .collect();
    let line_by_item: HashMap<&str, i64> = input
        .lines
        .iter()
        .map(|(id, q)| (id.as_str(), *q))
        .collect();
    for (line_id, qty) in &input.lines {
        let Some(item) = items.iter().find(|i| &i.id == line_id) else {
            return Err(bad(
                "Every returned item must belong to the original order.",
            ));
        };
        if *qty > item.quantity {
            return Err(bad(format!(
                "Return quantity cannot exceed the current order quantity for \"{}\" (available: {}).",
                item.product_name.as_deref().unwrap_or("item"),
                item.quantity
            )));
        }
    }

    let rtn_display_id = derive_rtn_display_id(&display_id);
    let orig_shipping = dec(&shipping_text);
    let orig_discount = dec(&discount_text);
    let orig_discount_type = discount_type
        .clone()
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| "flat".into());
    let adj_shipping = input
        .adjust_shipping
        .map(exact_num)
        .unwrap_or(orig_shipping);
    let adj_discount = input
        .adjust_discount
        .map(exact_num)
        .unwrap_or(orig_discount);
    let adj_discount_type = input
        .adjust_discount_type
        .clone()
        .or_else(|| discount_type.clone())
        .unwrap_or_else(|| "flat".into());

    let mut rtn_subtotal = Decimal::ZERO;
    let mut remaining_subtotal = Decimal::ZERO;
    for item in &items {
        let price = dec(&item.price);
        let returned = line_by_item.get(item.id.as_str()).copied().unwrap_or(0);
        rtn_subtotal += price * Decimal::from(returned);
        let remaining_qty = item.quantity - returned;
        if remaining_qty > 0 {
            remaining_subtotal += price * Decimal::from(remaining_qty);
        }
    }
    let effective_discount = if adj_discount_type == "percentage" {
        remaining_subtotal * adj_discount / Decimal::from(100)
    } else {
        adj_discount
    };
    let remaining_total_raw = remaining_subtotal + adj_shipping - effective_discount;
    let remaining_total = if remaining_total_raw > Decimal::ZERO {
        remaining_total_raw
    } else {
        Decimal::ZERO
    };

    let rtn_id = Uuid::new_v4().to_string();
    let now = core::now_iso();
    let mut first_entry = json!({
        "status": "Return Pending",
        "oldStatus": Value::Null,
        "timestamp": now,
        "note": format!("Return Order created from {display_id} (partial return)."),
        "performedBy": input.actor_email,
    });
    if let Some(reason) = &input.reason {
        first_entry["reason"] = json!(reason);
    }
    let timeline = Value::Array(vec![first_entry]).to_string();
    let shipping_json = shipping_address.clone().unwrap_or(Value::Null).to_string();
    let insert = sqlx::query(
        r#"INSERT INTO "Order" (
             tenant_id, id, "displayId", kind, "returnOfOrderId", "statusId",
             source, subtotal, "shippingCharge", discount, "discountType",
             total, "customerEmail", "customerPhone", "customerFirstName",
             "customerLastName", "customerCity", "customerState",
             "customerZip", "customerCountry", "guestName", "guestPhone",
             "shippingAddress", "billingAddress", "officeNotes", timeline,
             "ingestFlags", "createdAt", "updatedAt")
           VALUES ($1::uuid,$2,$3,'RETURN'::"OrderKind",$4,$5,
             'MANUAL'::"OrderSource",$6::numeric,0,0,'flat',$6::numeric,
             $7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17::jsonb,'{}'::jsonb,
             $18,$19::jsonb,'{}'::text[],(now() AT TIME ZONE 'UTC'),
             (now() AT TIME ZONE 'UTC'))"#,
    )
    .bind(t)
    .bind(&rtn_id)
    .bind(&rtn_display_id)
    .bind(original_id)
    .bind(&return_pending)
    .bind(persist(rtn_subtotal))
    .bind(&customer_email)
    .bind(&customer_phone)
    .bind(&customer_first)
    .bind(&customer_last)
    .bind(&customer_city)
    .bind(&customer_state)
    .bind(&customer_zip)
    .bind(&customer_country)
    .bind(&guest_name)
    .bind(&guest_phone)
    .bind(&shipping_json)
    .bind(&input.reason)
    .bind(&timeline)
    .execute(&mut *conn)
    .await;
    if let Err(e) = insert {
        // Partial unique index Order_returnOfOrderId_open_key backstop:
        // Node translates P2002 to this 409.
        if let sqlx::Error::Database(db) = &e
            && db.code().as_deref() == Some("23505")
        {
            return Err(ApiError::conflict(
                "An open Return Order already exists for this order.",
            ));
        }
        return Err(db_err(e));
    }

    for (line_id, qty) in &input.lines {
        let item = items
            .iter()
            .find(|i| &i.id == line_id)
            .ok_or_else(|| bad("Every returned item must belong to the original order."))?;
        let rtn_item_id = Uuid::new_v4().to_string();
        let combo_selection = item.combo_selection.as_ref().map(|v| v.to_string());
        sqlx::query(
            r#"INSERT INTO "OrderItem" (
                 tenant_id, id, "orderId", "productId", "variantId", "comboId",
                 "comboSelection", quantity, price, "sourceWarehouseId",
                 "sourceOrderItemId", "managedStockReserved",
                 "managedStockDeducted", "createdAt")
               VALUES ($1::uuid,$2,$3,$4,$5,$6,$7::jsonb,$8,$9::numeric,$10,$11,
                 false,false,(now() AT TIME ZONE 'UTC'))"#,
        )
        .bind(t)
        .bind(&rtn_item_id)
        .bind(&rtn_id)
        .bind(&item.product_id)
        .bind(&item.variant_id)
        .bind(&item.combo_id)
        .bind(&combo_selection)
        .bind(qty)
        .bind(persist(dec(&item.price)))
        .bind(&item.source_warehouse_id)
        .bind(&item.id)
        .execute(&mut *conn)
        .await
        .map_err(db_err)?;
        if item.combo_id.is_some() {
            let snaps: Vec<(Option<String>, String, Option<String>, i64)> = sqlx::query_as(
                r#"SELECT "comboItemId", "productId", "variantId", "unitQuantity"
                   FROM "OrderItemComboComponent"
                   WHERE tenant_id=$1::uuid AND "orderItemId"=$2
                   ORDER BY "createdAt" ASC, id ASC"#,
            )
            .bind(t)
            .bind(&item.id)
            .fetch_all(&mut *conn)
            .await
            .map_err(db_err)?;
            for (combo_item_id, product_id, variant_id, unit_quantity) in snaps {
                sqlx::query(
                    r#"INSERT INTO "OrderItemComboComponent" (
                         tenant_id, id, "orderItemId", "comboItemId",
                         "productId", "variantId", "unitQuantity",
                         "totalQuantity", "managedStockReserved",
                         "managedStockDeducted", "createdAt", "updatedAt")
                       VALUES ($1::uuid,$2,$3,$4,$5,$6,$7,$8,false,false,
                         (now() AT TIME ZONE 'UTC'),
                         (now() AT TIME ZONE 'UTC'))"#,
                )
                .bind(t)
                .bind(Uuid::new_v4().to_string())
                .bind(&rtn_item_id)
                .bind(&combo_item_id)
                .bind(&product_id)
                .bind(&variant_id)
                .bind(unit_quantity)
                .bind(unit_quantity * qty)
                .execute(&mut *conn)
                .await
                .map_err(db_err)?;
            }
        }
    }

    let cycle: Option<(String,)> = sqlx::query_as(
        r#"SELECT id FROM "OrderStockCycle"
           WHERE tenant_id=$1::uuid AND "orderId"=$2 AND status='ACTIVE'
           ORDER BY "createdAt" ASC, id ASC LIMIT 1"#,
    )
    .bind(t)
    .bind(original_id)
    .fetch_optional(&mut *conn)
    .await
    .map_err(db_err)?;
    let cycle_id = cycle.map(|r| r.0);

    for item in &items {
        let Some(returned) = line_by_item.get(item.id.as_str()).copied() else {
            continue;
        };
        let new_qty = item.quantity - returned;
        if new_qty <= 0 {
            release_holds(conn, t, cycle_id.as_deref(), item, &rtn_display_id).await?;
            sqlx::query(r#"DELETE FROM "OrderItem" WHERE tenant_id=$1::uuid AND id=$2"#)
                .bind(t)
                .bind(&item.id)
                .execute(&mut *conn)
                .await
                .map_err(db_err)?;
            continue;
        }
        sqlx::query(
            r#"UPDATE "OrderItem" SET quantity=$3
               WHERE tenant_id=$1::uuid AND id=$2"#,
        )
        .bind(t)
        .bind(&item.id)
        .bind(new_qty)
        .execute(&mut *conn)
        .await
        .map_err(db_err)?;
        if item.combo_id.is_some() {
            sqlx::query(
                r#"UPDATE "OrderItemComboComponent"
                   SET "totalQuantity"="unitQuantity"*$3,
                       "updatedAt"=(now() AT TIME ZONE 'UTC')
                   WHERE tenant_id=$1::uuid AND "orderItemId"=$2"#,
            )
            .bind(t)
            .bind(&item.id)
            .bind(new_qty)
            .execute(&mut *conn)
            .await
            .map_err(db_err)?;
        }
    }

    // Original totals / financial diff / status (only differing columns).
    let mut sets = vec![
        "subtotal=$3::numeric".to_string(),
        "total=$4::numeric".to_string(),
        format!("\"updatedAt\"={NOW}"),
    ];
    let mut binds: Vec<Option<String>> = vec![
        Some(persist(remaining_subtotal)),
        Some(persist(remaining_total)),
    ];
    let mut add_set = |col: &str, value: String, cast: &str| {
        binds.push(Some(value));
        sets.push(format!("\"{col}\"=${}{cast}", binds.len() + 2));
    };
    if adj_shipping != orig_shipping {
        add_set("shippingCharge", persist(adj_shipping), "::numeric");
    }
    if adj_discount != orig_discount {
        add_set("discount", persist(adj_discount), "::numeric");
    }
    if adj_discount_type != orig_discount_type {
        add_set("discountType", adj_discount_type.clone(), "");
    }
    if input.deliver_immediately {
        add_set("statusId", delivered.clone(), "");
    }
    let sql = format!(
        r#"UPDATE "Order" SET {} WHERE tenant_id=$1::uuid AND id=$2"#,
        sets.join(", ")
    );
    let mut q = sqlx::query(sqlx::AssertSqlSafe(sql.as_str()))
        .bind(t)
        .bind(original_id);
    for b in &binds {
        q = q.bind(b);
    }
    q.execute(&mut *conn).await.map_err(db_err)?;

    let mut entries: Vec<Value> = Vec::new();
    if adj_shipping != orig_shipping {
        entries.push(json!({
            "type": "shipping",
            "visibility": "public",
            "timestamp": now,
            "oldValue": js_dec(orig_shipping),
            "newValue": js_dec(adj_shipping),
            "note": format!(
                "Shipping adjusted on split: ৳{} → ৳{}",
                core::js_num(js_dec(orig_shipping)),
                core::js_num(js_dec(adj_shipping))
            ),
            "performedBy": input.actor_email,
        }));
    }
    if adj_discount != orig_discount || adj_discount_type != orig_discount_type {
        entries.push(json!({
            "type": "discount",
            "visibility": "public",
            "timestamp": now,
            "oldValue": js_dec(orig_discount),
            "newValue": js_dec(adj_discount),
            "discountType": adj_discount_type,
            "note": format!(
                "Discount adjusted on split: ৳{} ({}) → ৳{} ({})",
                core::js_num(js_dec(orig_discount)),
                orig_discount_type,
                core::js_num(js_dec(adj_discount)),
                adj_discount_type
            ),
            "performedBy": input.actor_email,
        }));
    }
    entries.push(if input.deliver_immediately {
        json!({
            "status": "Delivered",
            "oldStatus": "Partial",
            "timestamp": now,
            "note": format!(
                "Return Order {rtn_display_id} created — returned quantities removed and the remaining items marked delivered."
            ),
            "performedBy": input.actor_email,
        })
    } else {
        json!({
            "status": "Partial",
            "oldStatus": "Partial",
            "timestamp": now,
            "note": format!(
                "Return Order {rtn_display_id} created — returned quantities removed. Remaining items stay Partial and will be resolved by the courier."
            ),
            "performedBy": input.actor_email,
        })
    });
    if let Some(reason) = &input.reason {
        entries.push(json!({
            "type": "return-reason",
            "visibility": "private",
            "timestamp": now,
            "note": format!("Return reason: {reason}"),
            "performedBy": input.actor_email,
        }));
    }
    core::append_timeline(conn, t, original_id, &entries)
        .await
        .map_err(core_err)?;
    Ok(rtn_id)
}

/// Node `releaseHoldsForRemovedLine`: a fully-returned line's holds
/// must be released before the line disappears. Deducted lines are
/// left for `restore_for_return_order` at finalize.
async fn release_holds(
    conn: &mut PgConnection,
    t: Uuid,
    cycle_id: Option<&str>,
    item: &OrigItem,
    rtn_display_id: &str,
) -> Result<(), ApiError> {
    let reference = format!("Return Order: {rtn_display_id}");
    if item.combo_id.is_some() {
        #[allow(clippy::type_complexity)]
        let snaps: Vec<(
            String,
            String,
            Option<String>,
            i64,
            bool,
            bool,
            Option<String>,
            Option<bool>,
        )> = sqlx::query_as(
            r#"SELECT s.id, s."productId", s."variantId", s."totalQuantity",
                      s."managedStockReserved", s."managedStockDeducted",
                      p."availabilityMode"::text, p."manageStock"
               FROM "OrderItemComboComponent" s
               LEFT JOIN "Product" p ON p.id=s."productId"
                 AND p.tenant_id=$1::uuid
               WHERE s.tenant_id=$1::uuid AND s."orderItemId"=$2
               ORDER BY s."createdAt" ASC, s.id ASC"#,
        )
        .bind(t)
        .bind(&item.id)
        .fetch_all(&mut *conn)
        .await
        .map_err(db_err)?;
        for (snap_id, product_id, variant_id, total_qty, reserved, deducted, mode, manage) in snaps
        {
            if reserved && !deducted {
                release_managed(
                    conn,
                    t,
                    mode.as_deref(),
                    manage.unwrap_or(false),
                    &product_id,
                    variant_id.as_deref(),
                    total_qty,
                    &reference,
                )
                .await?;
            }
            if let Some(cycle) = cycle_id {
                release_allocated(conn, t, cycle, None, Some(&snap_id)).await?;
            }
        }
        return Ok(());
    }
    if item.managed_reserved
        && !item.managed_deducted
        && let Some(product_id) = &item.product_id
    {
        release_managed(
            conn,
            t,
            item.mode.as_deref(),
            item.manage_stock.unwrap_or(false),
            product_id,
            item.variant_id.as_deref(),
            item.quantity,
            &reference,
        )
        .await?;
    }
    if let Some(cycle) = cycle_id {
        release_allocated(conn, t, cycle, Some(&item.id), None).await?;
    }
    Ok(())
}

/// Node `releaseManagedHold`: counter already 0 (legacy/drift) must
/// never block RTN. Pre-checks the reserved counter instead of
/// catching inside the tx (a failed statement poisons a PG tx;
/// Prisma savepoints made the catch safe in Node).
#[allow(clippy::too_many_arguments)]
async fn release_managed(
    conn: &mut PgConnection,
    t: Uuid,
    mode: Option<&str>,
    manage_stock: bool,
    product_id: &str,
    variant_id: Option<&str>,
    qty: i64,
    reference: &str,
) -> Result<(), ApiError> {
    if mode != Some("MANAGED_STOCK") || !manage_stock {
        return Ok(());
    }
    let reserved: Option<(i64,)> = match variant_id {
        Some(vid) => sqlx::query_as(
            r#"SELECT "reservedStock" FROM "ProductVariant"
               WHERE tenant_id=$1::uuid AND id=$2 LIMIT 1"#,
        )
        .bind(t)
        .bind(vid)
        .fetch_optional(&mut *conn)
        .await
        .map_err(db_err)?,
        None => sqlx::query_as(
            r#"SELECT "reservedStock" FROM "Product"
               WHERE tenant_id=$1::uuid AND id=$2 LIMIT 1"#,
        )
        .bind(t)
        .bind(product_id)
        .fetch_optional(&mut *conn)
        .await
        .map_err(db_err)?,
    };
    match reserved {
        Some((r,)) if r >= qty => {}
        _ => {
            tracing::warn!(
                product_id,
                qty,
                "RTN removed-line hold release skipped (reserved counter short)"
            );
            return Ok(());
        }
    }
    core::operate_managed(
        conn,
        t,
        "release",
        &core::ManagedOp {
            product_id,
            variant_id,
            qty,
            reference,
            performed_by: Some("system"),
            ledger_type: Some("RELEASE"),
            reference_type: Some("ORDER"),
            reference_id: None,
        },
    )
    .await
    .map_err(core_err)?;
    Ok(())
}

/// Node `releaseAllocatedInTx`: free allocation reserved quantities
/// and mark the reservation RELEASED (no-op when already settled).
async fn release_allocated(
    conn: &mut PgConnection,
    t: Uuid,
    cycle_id: &str,
    order_item_id: Option<&str>,
    combo_component_id: Option<&str>,
) -> Result<(), ApiError> {
    let (parent, alloc, key_col, key_val) = match combo_component_id {
        Some(id) => (
            "ComboComponentPhysicalReservation",
            "ComboComponentPhysicalReservationAllocation",
            "componentId",
            id,
        ),
        None => match order_item_id {
            Some(id) => (
                "PhysicalReservation",
                "PhysicalReservationAllocation",
                "orderItemId",
                id,
            ),
            None => return Ok(()),
        },
    };
    let sql = format!(
        r#"SELECT id, status FROM "{parent}"
           WHERE tenant_id=$1::uuid AND "{key_col}"=$2 AND "cycleId"=$3
           LIMIT 1"#
    );
    let row: Option<(String, String)> = sqlx::query_as(sqlx::AssertSqlSafe(sql.as_str()))
        .bind(t)
        .bind(key_val)
        .bind(cycle_id)
        .fetch_optional(&mut *conn)
        .await
        .map_err(db_err)?;
    let Some((parent_id, status)) = row else {
        return Ok(());
    };
    if status == "RELEASED" || status == "CONSUMED" {
        return Ok(());
    }
    let sql = format!(
        r#"SELECT "physicalInventoryId", quantity FROM "{alloc}"
           WHERE tenant_id=$1::uuid AND "reservationId"=$2 ORDER BY id ASC"#
    );
    let allocs: Vec<(String, i64)> = sqlx::query_as(sqlx::AssertSqlSafe(sql.as_str()))
        .bind(t)
        .bind(&parent_id)
        .fetch_all(&mut *conn)
        .await
        .map_err(db_err)?;
    for (pi_id, qty) in allocs {
        sqlx::query(
            r#"UPDATE "PhysicalInventory"
               SET "reservedQuantity"="reservedQuantity"-$3,
                   "updatedAt"=clock_timestamp()
               WHERE tenant_id=$1::uuid AND id=$2"#,
        )
        .bind(t)
        .bind(&pi_id)
        .bind(qty)
        .execute(&mut *conn)
        .await
        .map_err(db_err)?;
    }
    let sql = format!(
        r#"UPDATE "{parent}" SET status='RELEASED',
             "updatedAt"=clock_timestamp()
           WHERE tenant_id=$1::uuid AND id=$2"#
    );
    sqlx::query(sqlx::AssertSqlSafe(sql.as_str()))
        .bind(t)
        .bind(&parent_id)
        .execute(&mut *conn)
        .await
        .map_err(db_err)?;
    Ok(())
}

// ---------------------------------------------------------------- finalize

pub(super) struct FinalizeInput {
    pub dispatch_id: String,
    pub expected_dispatch_status: String,
    pub order_id: String,
    pub order_status_name: String,
    /// (id, displayId) of the latest RTN, when one exists.
    pub rtn: Option<(String, String)>,
    pub partial_resolved: bool,
    pub consignment_id: Option<String>,
    pub courier: Option<String>,
    pub actor_email: String,
    /// Scanner-confirmed damage lines (productId, variantId,
    /// damagedQuantity); empty on the RTN HTTP path (Node).
    pub damage_items: Vec<(String, Option<String>, i64)>,
}

pub(super) enum FinalizeOutcome {
    /// Lost the dispatch claim race — report settled state, no mutation.
    Raced {
        dispatch_status: String,
        order_status: String,
    },
    Done {
        order_status: String,
        rtn_display_id: Option<String>,
        restored_items: Vec<Value>,
    },
}

/// Settlement line for damage mapping (Node settlementItems).
pub(super) struct SettlementItem {
    pub product_id: Option<String>,
    pub variant_id: Option<String>,
    pub quantity: i64,
    pub source_warehouse_id: Option<String>,
}

fn damage_key(product_id: Option<&str>, variant_id: Option<&str>) -> (String, String) {
    (
        product_id.unwrap_or_default().to_string(),
        variant_id.unwrap_or_default().to_string(),
    )
}

/// Node buildDamageMap: damagedQuantity floored, <=0 skipped,
/// line must belong to the settlement, cumulative cap per line.
pub(super) fn build_damage_map(
    requested: &[(String, Option<String>, i64)],
    settlement: &[SettlementItem],
) -> Result<HashMap<(String, String), i64>, ApiError> {
    let mut map: HashMap<(String, String), i64> = HashMap::new();
    for (product_id, variant_id, damaged) in requested {
        if *damaged <= 0 {
            continue;
        }
        if product_id.is_empty() {
            return Err(bad("Damage line is missing a product."));
        }
        let key = damage_key(Some(product_id), variant_id.as_deref());
        let Some(line) = settlement
            .iter()
            .find(|it| damage_key(it.product_id.as_deref(), it.variant_id.as_deref()) == key)
        else {
            return Err(bad("A damaged line is not part of this return."));
        };
        let next = map.get(&key).copied().unwrap_or(0) + damaged;
        if next > line.quantity {
            return Err(bad(format!(
                "Damaged quantity exceeds the returned quantity for product {product_id}."
            )));
        }
        map.insert(key, next);
    }
    Ok(map)
}

/// Node persistDispatchDamage: damage fact on the Return row in
/// the same tx as the stock movement; creates the row when the
/// courier flow had none. Returns the Return id.
#[allow(clippy::too_many_arguments)]
async fn persist_dispatch_damage(
    conn: &mut PgConnection,
    t: Uuid,
    order_id: &str,
    consignment_id: Option<&str>,
    courier: Option<&str>,
    return_type: &str,
    settlement: &[SettlementItem],
    damage_by_key: &HashMap<(String, String), i64>,
    actor_email: &str,
    now: &str,
) -> Result<String, ApiError> {
    #[allow(clippy::type_complexity)]
    let existing: Option<(String, String, Value, bool, Option<String>, Option<String>)> =
        sqlx::query_as(
            r#"SELECT id,"displayId",items,"stockReconciled",status::text,
                 CASE WHEN "receivedAt" IS NULL THEN NULL
                      ELSE to_char("receivedAt",'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') END
               FROM "Return"
               WHERE tenant_id=$1::uuid AND "orderId"=$2
                 AND status::text <> 'CLOSED'
                 AND ($3::text IS NULL OR "courierReturnId"=$3)
               ORDER BY "createdAt" DESC, id DESC LIMIT 1"#,
        )
        .bind(t)
        .bind(order_id)
        .bind(if return_type == "PARTIAL" {
            consignment_id
        } else {
            None
        })
        .fetch_optional(&mut *conn)
        .await
        .map_err(db_err)?;
    if let Some((_, display_id, _, reconciled, status, _)) = &existing
        && (*reconciled || status.as_deref() == Some("RESTOCKED"))
    {
        return Err(bad(format!(
            "Return {display_id} was already received — mark damage from its detail page."
        )));
    }
    let previous: Vec<Value> = existing
        .as_ref()
        .and_then(|e| e.2.as_array().cloned())
        .unwrap_or_default();
    let rows: Vec<Value> = settlement
        .iter()
        .map(|it| {
            let key = damage_key(it.product_id.as_deref(), it.variant_id.as_deref());
            let damaged = it
                .quantity
                .min(damage_by_key.get(&key).copied().unwrap_or(0));
            let prev = previous.iter().find(|r| {
                damage_key(
                    r.get("productId").and_then(Value::as_str),
                    r.get("variantId").and_then(Value::as_str),
                ) == key
            });
            let prev_damaged = prev
                .and_then(|r| r.get("damagedQuantity"))
                .and_then(Value::as_i64)
                .unwrap_or(0)
                .max(0);
            let total_damaged = it.quantity.min(prev_damaged + damaged);
            let mut row = json!({
                "productId": it.product_id,
                "variantId": it.variant_id,
                "quantity": it.quantity,
                "damagedQuantity": total_damaged,
            });
            if let Some(w) = &it.source_warehouse_id {
                row["warehouseId"] = json!(w);
            }
            if total_damaged > 0 {
                let mut log: Vec<Value> = prev
                    .and_then(|r| r.get("damageLog"))
                    .and_then(|v| v.as_array().cloned())
                    .unwrap_or_default();
                if damaged > 0 {
                    log.push(json!({
                        "qty": damaged, "at": now,
                        "phase": "receive", "by": actor_email,
                    }));
                }
                row["damageLog"] = Value::Array(log);
            }
            row
        })
        .collect();
    let received_by = core::resolve_received_by_id(conn, t, Some(actor_email))
        .await
        .map_err(core_err)?;
    if let Some((existing_id, _, _, _, _, received_at)) = &existing {
        sqlx::query(
            r#"UPDATE "Return" SET status='RESTOCKED'::"ReturnStatus",
                 items=$3::jsonb,"stockReconciled"=true,
                 "stockReconciledAt"=(now() AT TIME ZONE 'UTC'),
                 "receivedAt"=CASE WHEN $4::text IS NULL
                                   THEN (now() AT TIME ZONE 'UTC')
                                   ELSE "receivedAt" END,
                 "receivedById"=$5,"updatedAt"=(now() AT TIME ZONE 'UTC')
               WHERE tenant_id=$1::uuid AND id=$2"#,
        )
        .bind(t)
        .bind(existing_id)
        .bind(Value::Array(rows))
        .bind(received_at)
        .bind(&received_by)
        .execute(&mut *conn)
        .await
        .map_err(db_err)?;
        return Ok(existing_id.clone());
    }
    let display_id = core::mint_return_display_id(conn, t)
        .await
        .map_err(core_err)?;
    let id = Uuid::new_v4().to_string();
    sqlx::query(
        r#"INSERT INTO "Return" AS r
             (tenant_id,id,"orderId","displayId",type,status,items,source,
              courier,"courierReturnId","stockReconciled","stockReconciledAt",
              "receivedAt","receivedById","createdBy","createdAt","updatedAt")
           VALUES ($1::uuid,$2,$3,$4,$5::"ReturnType",'RESTOCKED'::"ReturnStatus",
                   $6::jsonb,'COURIER'::"ReturnSource",$7,$8,true,
                   (now() AT TIME ZONE 'UTC'),(now() AT TIME ZONE 'UTC'),
                   $9,$10,(now() AT TIME ZONE 'UTC'),(now() AT TIME ZONE 'UTC'))"#,
    )
    .bind(t)
    .bind(&id)
    .bind(order_id)
    .bind(&display_id)
    .bind(return_type)
    .bind(Value::Array(rows))
    .bind(courier)
    .bind(consignment_id)
    .bind(&received_by)
    .bind(actor_email)
    .execute(&mut *conn)
    .await
    .map_err(db_err)?;
    Ok(id)
}

/// Node finalize tx: atomic dispatch claim, then partial (RTN →
/// Returned + exact restore) or full (original → Returned +
/// restoreForOrder; heal step-through preserved, including Node's
/// duplicated Return Pending timeline entry).
pub(super) async fn finalize(
    conn: &mut PgConnection,
    t: Uuid,
    input: &FinalizeInput,
) -> Result<FinalizeOutcome, ApiError> {
    let claim: Option<(String,)> = sqlx::query_as(
        r#"UPDATE "Dispatch"
           SET status='RETURNED'::"DispatchStatus", "deliveredAt"=NULL,
               "updatedAt"=(now() AT TIME ZONE 'UTC')
           WHERE tenant_id=$1::uuid AND id=$2 AND status::text=$3
           RETURNING id"#,
    )
    .bind(t)
    .bind(&input.dispatch_id)
    .bind(&input.expected_dispatch_status)
    .fetch_optional(&mut *conn)
    .await
    .map_err(db_err)?;
    if claim.is_none() {
        let cur: Option<(String,)> = sqlx::query_as(
            r#"SELECT status::text FROM "Dispatch"
               WHERE tenant_id=$1::uuid AND id=$2 LIMIT 1"#,
        )
        .bind(t)
        .bind(&input.dispatch_id)
        .fetch_optional(&mut *conn)
        .await
        .map_err(db_err)?;
        let ord: Option<(String,)> = sqlx::query_as(
            r#"SELECT s.name FROM "Order" o
               JOIN "OrderStatus" s ON s.id=o."statusId" AND s.tenant_id=$1::uuid
               WHERE o.tenant_id=$1::uuid AND o.id=$2 LIMIT 1"#,
        )
        .bind(t)
        .bind(&input.order_id)
        .fetch_optional(&mut *conn)
        .await
        .map_err(db_err)?;
        return Ok(FinalizeOutcome::Raced {
            dispatch_status: cur.map(|r| r.0).unwrap_or_else(|| "RETURNED".into()),
            order_status: ord.map(|r| r.0).unwrap_or_else(|| "Unknown".into()),
        });
    }

    let now = core::now_iso();
    let returned = status_id(conn, t, "Returned").await?;
    let Some(returned) = returned else {
        return Err(config_incomplete());
    };
    let consignment = input.consignment_id.as_deref().unwrap_or("null");

    if input.partial_resolved
        && let Some((rtn_id, rtn_display_id)) = &input.rtn
    {
        let rtn_status: Option<(String,)> = sqlx::query_as(
            r#"SELECT s.name FROM "Order" o
               JOIN "OrderStatus" s ON s.id=o."statusId" AND s.tenant_id=$1::uuid
               WHERE o.tenant_id=$1::uuid AND o.id=$2 LIMIT 1"#,
        )
        .bind(t)
        .bind(rtn_id)
        .fetch_optional(&mut *conn)
        .await
        .map_err(db_err)?;
        if rtn_status.as_ref().map(|r| r.0.as_str()) != Some("Return Pending") {
            return Err(bad("The Return Order is not in a returnable state."));
        }
        #[allow(clippy::type_complexity)]
        let rtn_items: Vec<(Option<String>, Option<String>, i64, Option<String>)> = sqlx::query_as(
            r#"SELECT "productId", "variantId", quantity, "sourceWarehouseId"
                   FROM "OrderItem"
                   WHERE tenant_id=$1::uuid AND "orderId"=$2
                   ORDER BY "createdAt" ASC, id ASC"#,
        )
        .bind(t)
        .bind(rtn_id)
        .fetch_all(&mut *conn)
        .await
        .map_err(db_err)?;
        let settlement: Vec<SettlementItem> = rtn_items
            .iter()
            .map(|(p, v, q, w)| SettlementItem {
                product_id: p.clone(),
                variant_id: v.clone(),
                quantity: *q,
                source_warehouse_id: w.clone(),
            })
            .collect();
        let damage_by_key = build_damage_map(&input.damage_items, &settlement)?;
        if !damage_by_key.is_empty() {
            persist_dispatch_damage(
                conn,
                t,
                &input.order_id,
                input.consignment_id.as_deref(),
                input.courier.as_deref(),
                "PARTIAL",
                &settlement,
                &damage_by_key,
                &input.actor_email,
                &now,
            )
            .await?;
        }

        match restore_for_return_order(conn, t, rtn_id, &input.actor_email, &damage_by_key).await? {
            RestoreRtn::Restored | RestoreRtn::AlreadyRestored => {}
            RestoreRtn::Failed(reason) => {
                // Honest settlement: roll everything back so staff can
                // fix the stock data and retry (Node audit item 7).
                return Err(bad(format!(
                    "Returned quantities could not be fully restored to stock: \
                     {reason}. Nothing was settled — fix the stock data and retry."
                )));
            }
        }

        sqlx::query(
            r#"UPDATE "Order"
               SET "statusId"=$3, "returnedAt"=(now() AT TIME ZONE 'UTC'),
                   "updatedAt"=(now() AT TIME ZONE 'UTC')
               WHERE tenant_id=$1::uuid AND id=$2"#,
        )
        .bind(t)
        .bind(rtn_id)
        .bind(&returned)
        .execute(&mut *conn)
        .await
        .map_err(db_err)?;
        core::append_timeline(
            conn,
            t,
            rtn_id,
            &[json!({
                "status": "Returned",
                "oldStatus": "Return Pending",
                "timestamp": now,
                "note": format!(
                    "Return confirmed via dispatch {consignment}; returned quantities restored to stock."
                ),
                "performedBy": input.actor_email,
            })],
        )
        .await
        .map_err(core_err)?;

        // Audit entry on the ORIGINAL — it stays Delivered.
        let original_status: Option<(String,)> = sqlx::query_as(
            r#"SELECT s.name FROM "Order" o
               JOIN "OrderStatus" s ON s.id=o."statusId" AND s.tenant_id=$1::uuid
               WHERE o.tenant_id=$1::uuid AND o.id=$2 LIMIT 1"#,
        )
        .bind(t)
        .bind(&input.order_id)
        .fetch_optional(&mut *conn)
        .await
        .map_err(db_err)?;
        if let Some((name,)) = original_status {
            core::append_timeline(
                conn,
                t,
                &input.order_id,
                &[json!({
                    "status": name,
                    "oldStatus": name,
                    "timestamp": now,
                    "note": format!(
                        "Return Order {rtn_display_id} marked Returned — returned quantities restored to stock."
                    ),
                    "performedBy": input.actor_email,
                })],
            )
            .await
            .map_err(core_err)?;
        }

        return Ok(FinalizeOutcome::Done {
            order_status: "Delivered".into(),
            rtn_display_id: Some(rtn_display_id.clone()),
            restored_items: rtn_items
                .into_iter()
                .map(|(product_id, variant_id, quantity, _)| {
                    let damaged = quantity.min(
                        damage_by_key
                            .get(&damage_key(product_id.as_deref(), variant_id.as_deref()))
                            .copied()
                            .unwrap_or(0),
                    );
                    let mut item = json!({
                        "productId": product_id.unwrap_or_default(),
                        "variantId": variant_id,
                        "quantity": quantity - damaged,
                    });
                    if damaged > 0 {
                        item["damagedQuantity"] = json!(damaged);
                    }
                    item
                })
                .collect(),
        });
    }

    // Full return (incl. heal: dispatch advanced, order did not).
    let mut from_status = input.order_status_name.clone();
    if input.order_status_name != "Return Pending" {
        let return_pending = status_id(conn, t, "Return Pending").await?;
        let Some(return_pending) = return_pending else {
            return Err(config_incomplete());
        };
        sqlx::query(
            r#"UPDATE "Order"
               SET "statusId"=$3, "updatedAt"=(now() AT TIME ZONE 'UTC')
               WHERE tenant_id=$1::uuid AND id=$2"#,
        )
        .bind(t)
        .bind(&input.order_id)
        .bind(&return_pending)
        .execute(&mut *conn)
        .await
        .map_err(db_err)?;
        core::append_timeline(
            conn,
            t,
            &input.order_id,
            &[json!({
                "status": "Return Pending",
                "oldStatus": input.order_status_name,
                "timestamp": now,
                "note": format!("Return initiated via dispatch {consignment}."),
                "performedBy": input.actor_email,
            })],
        )
        .await
        .map_err(core_err)?;
        from_status = "Return Pending".into();
    }

    #[allow(clippy::type_complexity)]
    let full_items: Vec<(Option<String>, Option<String>, i64, Option<String>)> = sqlx::query_as(
        r#"SELECT "productId", "variantId", quantity, "sourceWarehouseId"
               FROM "OrderItem"
               WHERE tenant_id=$1::uuid AND "orderId"=$2
               ORDER BY "createdAt" ASC, id ASC"#,
    )
    .bind(t)
    .bind(&input.order_id)
    .fetch_all(&mut *conn)
    .await
    .map_err(db_err)?;
    let settlement: Vec<SettlementItem> = full_items
        .iter()
        .map(|(p, v, q, w)| SettlementItem {
            product_id: p.clone(),
            variant_id: v.clone(),
            quantity: *q,
            source_warehouse_id: w.clone(),
        })
        .collect();
    let damage_by_key = build_damage_map(&input.damage_items, &settlement)?;
    if damage_by_key.is_empty() {
        core::restore_for_order(conn, t, &input.order_id, "return", Some(&input.actor_email))
            .await
            .map_err(core_err)?;
    } else {
        // Node: persist damage row, then item-level restore of
        // GOOD units only (restoreForReturnItems).
        let return_id = persist_dispatch_damage(
            conn,
            t,
            &input.order_id,
            input.consignment_id.as_deref(),
            input.courier.as_deref(),
            "FULL",
            &settlement,
            &damage_by_key,
            &input.actor_email,
            &now,
        )
        .await?;
        let items: Vec<core::ReturnItem> = settlement
            .iter()
            .map(|it| core::ReturnItem {
                product_id: it.product_id.clone().unwrap_or_default(),
                variant_id: it.variant_id.clone(),
                quantity: it.quantity,
                damaged_quantity: damage_by_key
                    .get(&damage_key(
                        it.product_id.as_deref(),
                        it.variant_id.as_deref(),
                    ))
                    .copied()
                    .unwrap_or(0),
                damage_log: Vec::new(),
                warehouse_id: it.source_warehouse_id.clone(),
            })
            .collect();
        core::restore_for_return_items(
            conn,
            t,
            &input.order_id,
            &items,
            &return_id,
            Some(&input.actor_email),
        )
        .await
        .map_err(core_err)?;
    }

    sqlx::query(
        r#"UPDATE "Order"
           SET "statusId"=$3, "updatedAt"=(now() AT TIME ZONE 'UTC')
           WHERE tenant_id=$1::uuid AND id=$2"#,
    )
    .bind(t)
    .bind(&input.order_id)
    .bind(&returned)
    .execute(&mut *conn)
    .await
    .map_err(db_err)?;
    // Node appends the Return Pending entry again here (heal path
    // therefore records it twice) — preserved exactly.
    core::append_timeline(
        conn,
        t,
        &input.order_id,
        &[
            json!({
                "status": "Return Pending",
                "oldStatus": input.order_status_name,
                "timestamp": now,
                "note": format!("Return initiated via dispatch {consignment}."),
                "performedBy": input.actor_email,
            }),
            json!({
                "status": "Returned",
                "oldStatus": from_status,
                "timestamp": now,
                "note": format!(
                    "Return confirmed via dispatch {consignment}; stock restored."
                ),
                "performedBy": input.actor_email,
            }),
        ],
    )
    .await
    .map_err(core_err)?;

    Ok(FinalizeOutcome::Done {
        order_status: "Returned".into(),
        rtn_display_id: None,
        restored_items: full_items
            .into_iter()
            .map(|(product_id, variant_id, quantity, _)| {
                let damaged = damage_by_key
                    .get(&damage_key(product_id.as_deref(), variant_id.as_deref()))
                    .copied()
                    .unwrap_or(0);
                let mut item = json!({
                    "productId": product_id.unwrap_or_default(),
                    "variantId": variant_id,
                    "quantity": quantity - damaged,
                });
                if damaged > 0 {
                    item["damagedQuantity"] = json!(damaged);
                }
                item
            })
            .collect(),
    })
}

// ------------------------------------------- restoreForReturnOrder (RTN)

enum RestoreRtn {
    Restored,
    AlreadyRestored,
    Failed(String),
}

#[derive(Clone, Copy)]
struct Claim {
    deducted: bool,
    reserved: bool,
}

struct ProductInfo {
    id: String,
    mode: Option<String>,
    manage_stock: bool,
    warehouse_id: Option<String>,
    name: Option<String>,
}

/// Node `restoreForReturnOrder`: restore EXACTLY the RTN quantities,
/// claim-aware per original line, idempotent via `stockRestored`.
/// Damaged units (scanner leg) are never restocked: good =
/// quantity - damaged, capped per line, costing wanted likewise.
async fn restore_for_return_order(
    conn: &mut PgConnection,
    t: Uuid,
    rtn_id: &str,
    actor_email: &str,
    damage_by_key: &HashMap<(String, String), i64>,
) -> Result<RestoreRtn, ApiError> {
    let rtn: Option<(String, String, bool, Option<String>)> = sqlx::query_as(
        r#"SELECT kind::text, "displayId", "stockRestored", "returnOfOrderId"
           FROM "Order" WHERE tenant_id=$1::uuid AND id=$2 LIMIT 1"#,
    )
    .bind(t)
    .bind(rtn_id)
    .fetch_optional(&mut *conn)
    .await
    .map_err(db_err)?;
    let Some((kind, display_id, stock_restored, original_id)) = rtn else {
        return Err(bad("Return order not found"));
    };
    if kind != "RETURN" {
        return Err(bad("Return order not found"));
    }
    if stock_restored {
        return Ok(RestoreRtn::AlreadyRestored);
    }
    let im_enabled = core::inventory_management_enabled(conn, t)
        .await
        .map_err(core_err)?;
    let reference = format!("RTN RESTORE: {display_id}");

    let cycle_id: Option<String> = match &original_id {
        Some(oid) => {
            let row: Option<(String,)> = sqlx::query_as(
                r#"SELECT id FROM "OrderStockCycle"
                   WHERE tenant_id=$1::uuid AND "orderId"=$2
                   ORDER BY CASE WHEN status='ACTIVE' THEN 0 ELSE 1 END,
                            "createdAt" ASC, id ASC LIMIT 1"#,
            )
            .bind(t)
            .bind(oid)
            .fetch_optional(&mut *conn)
            .await
            .map_err(db_err)?;
            row.map(|r| r.0)
        }
        None => None,
    };

    #[allow(clippy::type_complexity)]
    let item_rows: Vec<(
        String,
        Option<String>,
        Option<String>,
        Option<String>,
        i64,
        bool,
        Option<String>,
        Option<String>,
        Option<String>,
        Option<bool>,
        Option<String>,
        Option<String>,
    )> = sqlx::query_as(
        r#"SELECT i.id, i."productId", i."variantId", i."comboId", i.quantity,
                  i."isManual", i."sourceWarehouseId", i."sourceOrderItemId",
                  p."availabilityMode"::text, p."manageStock",
                  p."warehouseId", p.name
           FROM "OrderItem" i
           LEFT JOIN "Product" p ON p.id=i."productId" AND p.tenant_id=$1::uuid
           WHERE i.tenant_id=$1::uuid AND i."orderId"=$2
           ORDER BY i."createdAt" ASC, i.id ASC"#,
    )
    .bind(t)
    .bind(rtn_id)
    .fetch_all(&mut *conn)
    .await
    .map_err(db_err)?;

    let mut failures: Vec<String> = Vec::new();
    // (sourceOrderItemId, comboId, quantity) for the costing leg.
    #[allow(clippy::type_complexity)]
    let mut costing_items: Vec<(String, bool, i64, Option<String>, Option<String>)> = Vec::new();

    for (
        item_id,
        product_id,
        variant_id,
        combo_id,
        quantity,
        is_manual,
        source_warehouse_id,
        source_order_item_id,
        mode,
        manage_stock,
        product_warehouse,
        product_name,
    ) in &item_rows
    {
        if *is_manual || (product_id.is_none() && combo_id.is_none()) {
            continue;
        }
        if let Some(src) = source_order_item_id {
            costing_items.push((
                src.clone(),
                combo_id.is_some(),
                *quantity,
                product_id.clone(),
                variant_id.clone(),
            ));
        }
        // Claim evidence from the original line; a deleted line means
        // the units had been deducted (split left the claim for us).
        let (line_claim, orig_snaps) = match source_order_item_id {
            Some(src) => {
                let orig: Option<(bool, bool)> = sqlx::query_as(
                    r#"SELECT "managedStockDeducted", "managedStockReserved"
                       FROM "OrderItem" WHERE tenant_id=$1::uuid AND id=$2
                       LIMIT 1"#,
                )
                .bind(t)
                .bind(src)
                .fetch_optional(&mut *conn)
                .await
                .map_err(db_err)?;
                let claim = match orig {
                    Some((deducted, reserved)) => Claim { deducted, reserved },
                    None => Claim {
                        deducted: true,
                        reserved: false,
                    },
                };
                let snaps: Vec<(String, String, Option<String>, bool, bool)> = sqlx::query_as(
                    r#"SELECT id, "productId", "variantId",
                                  "managedStockDeducted", "managedStockReserved"
                           FROM "OrderItemComboComponent"
                           WHERE tenant_id=$1::uuid AND "orderItemId"=$2
                           ORDER BY "createdAt" ASC, id ASC"#,
                )
                .bind(t)
                .bind(src)
                .fetch_all(&mut *conn)
                .await
                .map_err(db_err)?;
                (claim, snaps)
            }
            None => (
                Claim {
                    deducted: true,
                    reserved: false,
                },
                Vec::new(),
            ),
        };

        if combo_id.is_some() {
            #[allow(clippy::type_complexity)]
            let snaps: Vec<(
                String,
                Option<String>,
                i64,
                Option<String>,
                Option<bool>,
                Option<String>,
                Option<String>,
            )> = sqlx::query_as(
                r#"SELECT s."productId", s."variantId", s."totalQuantity",
                          p."availabilityMode"::text, p."manageStock",
                          p."warehouseId", p.name
                   FROM "OrderItemComboComponent" s
                   LEFT JOIN "Product" p ON p.id=s."productId"
                     AND p.tenant_id=$1::uuid
                   WHERE s.tenant_id=$1::uuid AND s."orderItemId"=$2
                   ORDER BY s."createdAt" ASC, s.id ASC"#,
            )
            .bind(t)
            .bind(item_id)
            .fetch_all(&mut *conn)
            .await
            .map_err(db_err)?;
            for (snap_product, snap_variant, total_qty, s_mode, s_manage, s_wh, s_name) in snaps {
                let damaged = total_qty.min(
                    damage_by_key
                        .get(&damage_key(Some(&snap_product), snap_variant.as_deref()))
                        .copied()
                        .unwrap_or(0)
                        .max(0),
                );
                let good = total_qty - damaged;
                if good <= 0 {
                    continue;
                }
                let orig_snap = orig_snaps
                    .iter()
                    .find(|s| s.1 == snap_product && s.2.as_deref() == snap_variant.as_deref());
                let snap_claim = match orig_snap {
                    Some(s) => Claim {
                        deducted: s.3,
                        reserved: s.4,
                    },
                    None => line_claim,
                };
                let product = ProductInfo {
                    id: snap_product.clone(),
                    mode: s_mode,
                    manage_stock: s_manage.unwrap_or(false),
                    warehouse_id: s_wh,
                    name: s_name,
                };
                restore_managed(
                    conn,
                    t,
                    &product,
                    snap_variant.as_deref(),
                    good,
                    &reference,
                    actor_email,
                    snap_claim,
                )
                .await?;
                let failure = restore_physical(
                    conn,
                    t,
                    &product,
                    snap_variant.as_deref(),
                    good,
                    source_warehouse_id.as_deref(),
                    im_enabled,
                    &reference,
                    actor_email,
                    cycle_id.as_deref(),
                    "COMBO_COMPONENT",
                    orig_snap.map(|s| s.0.as_str()),
                    snap_claim,
                )
                .await?;
                if let Some(reason) = failure {
                    failures.push(format!(
                        "{}: {reason}",
                        product.name.as_deref().unwrap_or(&snap_product)
                    ));
                }
            }
            continue;
        }

        let Some(pid) = product_id else { continue };
        let product = ProductInfo {
            id: pid.clone(),
            mode: mode.clone(),
            manage_stock: manage_stock.unwrap_or(false),
            warehouse_id: product_warehouse.clone(),
            name: product_name.clone(),
        };
        let damaged = (*quantity).min(
            damage_by_key
                .get(&damage_key(product_id.as_deref(), variant_id.as_deref()))
                .copied()
                .unwrap_or(0)
                .max(0),
        );
        let good = *quantity - damaged;
        if good <= 0 {
            continue;
        }
        restore_managed(
            conn,
            t,
            &product,
            variant_id.as_deref(),
            good,
            &reference,
            actor_email,
            line_claim,
        )
        .await?;
        let failure = restore_physical(
            conn,
            t,
            &product,
            variant_id.as_deref(),
            good,
            source_warehouse_id.as_deref(),
            im_enabled,
            &reference,
            actor_email,
            cycle_id.as_deref(),
            "ORDER_ITEM",
            source_order_item_id.as_deref(),
            line_claim,
        )
        .await?;
        if let Some(reason) = failure {
            failures.push(format!(
                "{}: {reason}",
                product.name.as_deref().unwrap_or(pid)
            ));
        }
    }

    // Costing-lot restoration scoped to the original consumptions.
    if original_id.is_some()
        && let Some(cycle) = &cycle_id
    {
        let return_reference = format!("rtn-{rtn_id}");
        for (src, is_combo, qty, product_id, variant_id) in &costing_items {
            if *is_combo {
                let snaps: Vec<(String, i64, Option<String>, Option<String>)> = sqlx::query_as(
                    r#"SELECT id, "unitQuantity", "productId", "variantId"
                       FROM "OrderItemComboComponent"
                       WHERE tenant_id=$1::uuid AND "orderItemId"=$2
                       ORDER BY "createdAt" ASC, id ASC"#,
                )
                .bind(t)
                .bind(src)
                .fetch_all(&mut *conn)
                .await
                .map_err(db_err)?;
                for (snap_id, unit_qty, snap_product, snap_variant) in snaps {
                    let total = unit_qty * qty;
                    let damaged = total.min(
                        damage_by_key
                            .get(&damage_key(
                                snap_product.as_deref(),
                                snap_variant.as_deref(),
                            ))
                            .copied()
                            .unwrap_or(0)
                            .max(0),
                    );
                    core::restore_costing_consumption(
                        conn,
                        t,
                        cycle,
                        "COMBO_COMPONENT",
                        &snap_id,
                        total - damaged,
                        &return_reference,
                    )
                    .await
                    .map_err(core_err)?;
                }
            } else {
                let damaged = (*qty).min(
                    damage_by_key
                        .get(&damage_key(product_id.as_deref(), variant_id.as_deref()))
                        .copied()
                        .unwrap_or(0)
                        .max(0),
                );
                core::restore_costing_consumption(
                    conn,
                    t,
                    cycle,
                    "ORDER_ITEM",
                    src,
                    qty - damaged,
                    &return_reference,
                )
                .await
                .map_err(core_err)?;
            }
        }
    }

    if !failures.is_empty() {
        return Ok(RestoreRtn::Failed(failures.join("; ")));
    }
    sqlx::query(
        r#"UPDATE "Order" SET "stockRestored"=true,
             "updatedAt"=(now() AT TIME ZONE 'UTC')
           WHERE tenant_id=$1::uuid AND id=$2"#,
    )
    .bind(t)
    .bind(rtn_id)
    .execute(&mut *conn)
    .await
    .map_err(db_err)?;
    Ok(RestoreRtn::Restored)
}

/// Node `restoreManagedStock`: only the layer the original flags
/// prove engaged moves; Q6 counter-settle when the product left
/// MANAGED_STOCK.
#[allow(clippy::too_many_arguments)]
async fn restore_managed(
    conn: &mut PgConnection,
    t: Uuid,
    product: &ProductInfo,
    variant_id: Option<&str>,
    qty: i64,
    reference: &str,
    actor_email: &str,
    claim: Claim,
) -> Result<(), ApiError> {
    let performed_by = if actor_email.is_empty() {
        "system"
    } else {
        actor_email
    };
    if product.mode.as_deref() != Some("MANAGED_STOCK") || !product.manage_stock {
        if claim.deducted {
            core::release_held_reservation(
                conn,
                t,
                &product.id,
                variant_id,
                qty,
                reference,
                Some(performed_by),
            )
            .await;
        } else if claim.reserved {
            // Node swallows; pre-check the counter (tx poisoning).
            let reserved: Option<(i64,)> = match variant_id {
                Some(vid) => sqlx::query_as(
                    r#"SELECT "reservedStock" FROM "ProductVariant"
                       WHERE tenant_id=$1::uuid AND id=$2 LIMIT 1"#,
                )
                .bind(t)
                .bind(vid)
                .fetch_optional(&mut *conn)
                .await
                .map_err(db_err)?,
                None => sqlx::query_as(
                    r#"SELECT "reservedStock" FROM "Product"
                       WHERE tenant_id=$1::uuid AND id=$2 LIMIT 1"#,
                )
                .bind(t)
                .bind(&product.id)
                .fetch_optional(&mut *conn)
                .await
                .map_err(db_err)?,
            };
            if matches!(reserved, Some((r,)) if r >= qty) {
                core::operate_managed(
                    conn,
                    t,
                    "release",
                    &core::ManagedOp {
                        product_id: &product.id,
                        variant_id,
                        qty,
                        reference,
                        performed_by: Some(performed_by),
                        ledger_type: Some("CANCEL_RELEASE"),
                        reference_type: None,
                        reference_id: None,
                    },
                )
                .await
                .map_err(core_err)?;
            } else {
                tracing::warn!(
                    product_id = %product.id,
                    "RTN managed claim settle skipped (reserved counter short)"
                );
            }
        }
        return Ok(());
    }
    if claim.deducted {
        core::operate_managed(
            conn,
            t,
            "add",
            &core::ManagedOp {
                product_id: &product.id,
                variant_id,
                qty,
                reference,
                performed_by: Some(performed_by),
                ledger_type: Some("RETURN"),
                reference_type: Some("RETURN"),
                reference_id: None,
            },
        )
        .await
        .map_err(core_err)?;
    } else if claim.reserved {
        core::operate_managed(
            conn,
            t,
            "release",
            &core::ManagedOp {
                product_id: &product.id,
                variant_id,
                qty,
                reference,
                performed_by: Some(performed_by),
                ledger_type: Some("CANCEL_RELEASE"),
                reference_type: Some("ORDER"),
                reference_id: None,
            },
        )
        .await
        .map_err(core_err)?;
    }
    Ok(())
}

/// Node `restorePhysicalStock`: reservation-aware. Returns
/// `Some(reason)` only when a required leg could not run.
#[allow(clippy::too_many_arguments)]
async fn restore_physical(
    conn: &mut PgConnection,
    t: Uuid,
    product: &ProductInfo,
    variant_id: Option<&str>,
    qty: i64,
    source_warehouse_id: Option<&str>,
    im_enabled: bool,
    reference: &str,
    actor_email: &str,
    cycle_id: Option<&str>,
    reference_type: &str,
    reference_id: Option<&str>,
    claim: Claim,
) -> Result<Option<String>, ApiError> {
    if !core::router_pi_add(product.mode.as_deref(), im_enabled) {
        return Ok(None);
    }
    let performed_by = if actor_email.is_empty() {
        "system"
    } else {
        actor_email
    };

    if let (Some(cycle), Some(ref_id)) = (cycle_id, reference_id) {
        let (parent, alloc, key_col) = if reference_type == "COMBO_COMPONENT" {
            (
                "ComboComponentPhysicalReservation",
                "ComboComponentPhysicalReservationAllocation",
                "componentId",
            )
        } else {
            (
                "PhysicalReservation",
                "PhysicalReservationAllocation",
                "orderItemId",
            )
        };
        let sql = format!(
            r#"SELECT id, status, "warehouseId" FROM "{parent}"
               WHERE tenant_id=$1::uuid AND "{key_col}"=$2 AND "cycleId"=$3
               LIMIT 1"#
        );
        let reservation: Option<(String, String, Option<String>)> =
            sqlx::query_as(sqlx::AssertSqlSafe(sql.as_str()))
                .bind(t)
                .bind(ref_id)
                .bind(cycle)
                .fetch_optional(&mut *conn)
                .await
                .map_err(db_err)?;
        if let Some((res_id, status, res_warehouse)) = reservation {
            if status == "RESTORED" || status == "RELEASED" {
                return Ok(None);
            }
            let sql = format!(
                r#"SELECT "physicalInventoryId", quantity FROM "{alloc}"
                   WHERE tenant_id=$1::uuid AND "reservationId"=$2
                   ORDER BY id ASC"#
            );
            let allocs: Vec<(String, i64)> = sqlx::query_as(sqlx::AssertSqlSafe(sql.as_str()))
                .bind(t)
                .bind(&res_id)
                .fetch_all(&mut *conn)
                .await
                .map_err(db_err)?;
            if status == "ACTIVE" {
                // Never deducted physically — free the hold share only.
                let mut budget = qty;
                for (pi_id, alloc_qty) in &allocs {
                    if budget <= 0 {
                        break;
                    }
                    let take = (*alloc_qty).min(budget);
                    if take <= 0 {
                        continue;
                    }
                    let done: Option<(String,)> = sqlx::query_as(
                        r#"UPDATE "PhysicalInventory"
                           SET "reservedQuantity"="reservedQuantity"-$3,
                               "updatedAt"=clock_timestamp()
                           WHERE tenant_id=$1::uuid AND id=$2
                             AND "reservedQuantity">=$3
                           RETURNING id"#,
                    )
                    .bind(t)
                    .bind(pi_id)
                    .bind(take)
                    .fetch_optional(&mut *conn)
                    .await
                    .map_err(db_err)?;
                    if done.is_some() {
                        budget -= take;
                    }
                }
                return Ok(None);
            }
            // CONSUMED: restore into the allocation warehouses.
            let mut remaining = qty;
            for (pi_id, alloc_qty) in &allocs {
                if remaining <= 0 {
                    break;
                }
                let take = (*alloc_qty).min(remaining);
                if take <= 0 {
                    continue;
                }
                remaining -= take;
                let pi: Option<(String,)> = sqlx::query_as(
                    r#"SELECT "warehouseId" FROM "PhysicalInventory"
                       WHERE tenant_id=$1::uuid AND id=$2 LIMIT 1"#,
                )
                .bind(t)
                .bind(pi_id)
                .fetch_optional(&mut *conn)
                .await
                .map_err(db_err)?;
                let warehouse = pi
                    .map(|r| r.0)
                    .or_else(|| res_warehouse.clone())
                    .unwrap_or_default();
                core::operate_physical(
                    conn,
                    t,
                    "add",
                    &core::PhysicalOp {
                        product_id: &product.id,
                        variant_id,
                        warehouse_id: &warehouse,
                        qty: take,
                        reference,
                        performed_by: Some(performed_by),
                        ledger_type: Some("RESTORATION"),
                        consumes_reservation: None,
                    },
                )
                .await
                .map_err(core_err)?;
            }
            if remaining > 0 {
                return Ok(Some(format!(
                    "physical allocations cover {}/{qty} unit(s); {remaining} unit(s) have no allocation to restore into",
                    qty - remaining
                )));
            }
            return Ok(None);
        }
        // No reservation: a FULFILLMENT consumption proves deduction —
        // restoring blind would fabricate stock; fail honestly.
        let consumption: Option<(String,)> = sqlx::query_as(
            r#"SELECT id FROM "CostingLotConsumption"
               WHERE tenant_id=$1::uuid AND "cycleId"=$2
                 AND "referenceType"=$3 AND "referenceId"=$4
                 AND type::text='FULFILLMENT' LIMIT 1"#,
        )
        .bind(t)
        .bind(cycle)
        .bind(reference_type)
        .bind(ref_id)
        .fetch_optional(&mut *conn)
        .await
        .map_err(db_err)?;
        if consumption.is_some() {
            return Ok(Some(
                "physical stock was deducted (costing consumption exists) but the \
                 physical reservation is missing — cannot restore without it"
                    .into(),
            ));
        }
        return Ok(None);
    }

    // Legacy: no cycle / no original-line link.
    if !claim.deducted {
        return Ok(None);
    }
    let Some(warehouse) = source_warehouse_id.or(product.warehouse_id.as_deref()) else {
        return Ok(Some(
            "no warehouse resolvable for the physical restore".into(),
        ));
    };
    core::operate_physical(
        conn,
        t,
        "add",
        &core::PhysicalOp {
            product_id: &product.id,
            variant_id,
            warehouse_id: warehouse,
            qty,
            reference,
            performed_by: Some(performed_by),
            ledger_type: Some("RESTORATION"),
            consumes_reservation: None,
        },
    )
    .await
    .map_err(core_err)?;
    Ok(None)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn money_exactness() {
        assert_eq!(persist(dec("10.005")), "10.01");
        assert_eq!(persist(dec("10.50")), "10.5");
        assert_eq!(exact_num(0.1), dec("0.1"));
        assert_eq!(js_dec(dec("300.00")), 300.0);
        // Remaining-total clamp + percentage discount arithmetic.
        let remaining = dec("200") + dec("60") - dec("200") * dec("10") / dec("100");
        assert_eq!(persist(remaining), "240");
    }
}
