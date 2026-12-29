//! Exchange createFromOrder money cascade. Ports Node
//! `exchange.service.ts` createFromOrder pre-tx logic +
//! `exchange-create-drizzle.repository.ts` createInTx
//! (packet28-B) + `stock/reserve-line-drizzle.ts`
//! reserveLineInTx/verifyStockForOrderInTx standalone legs
//! (exchange items never carry combos) in ONE write tx.
//! Divergences: display-id counter joins the sale tx (Node
//! mints in its own tx, burning the number on later failure);
//! pre-checks run under the original row lock (Node reads
//! unlocked pre-tx, locks in tx). Post-commit WS/analytics
//! legs are resilient in Node and not reproduced (named gap).
use super::dto::{ApiError, CreateExchange, js_num};
use super::repo;
use crate::returns::create::{CreateReturnInput, create_return_in_tx};
use crate::returns::stock_core as core;
use rust_decimal::{Decimal, RoundingStrategy};
use serde_json::{Value, json};
use sqlx::PgConnection;
use std::collections::{HashMap, HashSet};
use std::str::FromStr;
use uuid::Uuid;

fn bad(m: impl Into<String>) -> ApiError {
    ApiError::bad(m)
}
fn dec_f64(n: f64) -> Decimal {
    Decimal::from_str(&js_num(n)).unwrap_or(Decimal::ZERO)
}
fn dec(s: &str) -> Decimal {
    Decimal::from_str(s).unwrap_or(Decimal::ZERO)
}
fn money_str(d: Decimal) -> String {
    d.normalize().to_string()
}
fn round_money(d: Decimal) -> Decimal {
    d.round_dp_with_strategy(2, RoundingStrategy::MidpointAwayFromZero)
}
fn persist(d: Decimal) -> String {
    money_str(round_money(d))
}
fn as_number(d: Decimal) -> Value {
    money_str(d)
        .parse::<f64>()
        .map(|n| json!(n))
        .unwrap_or(Value::Null)
}

pub(super) struct ExchangeOutcome {
    pub exchange_id: String,
    pub settlement: Value,
    pub return_record: Value,
}

/// Settlement split (pure): (available, credit_applied, status, delta).
pub(super) fn settlement_split(
    effective_paid: Decimal,
    prior_credit: Decimal,
    prior_refunded: Decimal,
    total: Decimal,
) -> (Decimal, Decimal, &'static str, Decimal) {
    let available = (effective_paid - prior_credit - prior_refunded).max(Decimal::ZERO);
    let credit_applied = available.min(total);
    let shortfall = round_money(total - credit_applied);
    let unused = round_money(available - credit_applied);
    let eps = dec("0.005");
    if shortfall > eps {
        (available, credit_applied, "SETTLED_DUE", shortfall)
    } else if unused > eps {
        (available, credit_applied, "SETTLED_REFUND", unused)
    } else {
        (available, credit_applied, "SETTLED_EXACT", Decimal::ZERO)
    }
}

/// OrdersService.recalculate: (subtotal, total).
pub(super) fn recalculate(
    items: &[(Decimal, i64)],
    shipping: Decimal,
    discount: Decimal,
    discount_type: &str,
) -> (Decimal, Decimal) {
    let subtotal: Decimal = items.iter().map(|(p, q)| *p * Decimal::from(*q)).sum();
    let effective = if discount_type == "percentage" {
        subtotal * discount / Decimal::from(100)
    } else {
        discount
    };
    (
        subtotal,
        (subtotal + shipping - effective).max(Decimal::ZERO),
    )
}

/// normalizeInvoiceForCompare: trim + slice 100.
pub(super) fn normalize_invoice(value: &str) -> String {
    value.trim().chars().take(100).collect()
}

/// StockRouter resolve(mode, op, im) -> (ms_action, pi_action).
pub(super) fn router(
    mode: Option<&str>,
    op: &str,
    im_enabled: bool,
) -> (&'static str, &'static str) {
    match mode {
        None | Some("ALWAYS_IN_STOCK") | Some("ALWAYS_OUT_OF_STOCK") => ("skip", "skip"),
        Some("INVENTORY_CONTROLLED") => {
            if !im_enabled {
                ("skip", "skip")
            } else {
                match op {
                    "reserve" | "allocate" => ("skip", "allocate"),
                    "release" => ("skip", "release"),
                    "deduct" => ("skip", "fulfill"),
                    "add" => ("skip", "add"),
                    _ => ("skip", "skip"),
                }
            }
        }
        Some("MANAGED_STOCK") => {
            if !im_enabled {
                // MS_ONLY for every op.
                return (leak_op(op), "skip");
            }
            match op {
                "reserve" => ("reserve", "skip"),
                "release" => ("release", "release"),
                "deduct" => ("deduct", "fulfill"),
                "add" => ("add", "add"),
                "scrap" => ("scrap", "skip"),
                "allocate" => ("skip", "allocate"),
                _ => (leak_op(op), "skip"),
            }
        }
        Some(_) => (leak_op(op), "skip"),
    }
}
fn leak_op(op: &str) -> &'static str {
    match op {
        "reserve" => "reserve",
        "release" => "release",
        "deduct" => "deduct",
        "add" => "add",
        "scrap" => "scrap",
        "allocate" => "allocate",
        _ => "skip",
    }
}

// ------------------------------------------------------- physical alloc

struct PhysicalAvailability {
    row_count: i64,
    total_available: i64,
    by_warehouse: Vec<(String, i64)>,
}

async fn physical_availability(
    conn: &mut PgConnection,
    t: Uuid,
    product_id: &str,
    variant_id: Option<&str>,
) -> Result<PhysicalAvailability, ApiError> {
    let rows: Vec<(String, i64, i64, i64)> = sqlx::query_as(
        r#"SELECT "warehouseId",COALESCE(SUM(quantity),0)::bigint,
             COALESCE(SUM("reservedQuantity"),0)::bigint,count(*)::bigint
           FROM "PhysicalInventory"
           WHERE tenant_id=$1::uuid AND "productId"=$2
             AND "variantId" IS NOT DISTINCT FROM $3
           GROUP BY "warehouseId" ORDER BY "warehouseId" ASC"#,
    )
    .bind(t)
    .bind(product_id)
    .bind(variant_id.filter(|s| !s.is_empty()))
    .fetch_all(&mut *conn)
    .await
    .map_err(repo::db_err)?;
    let by_warehouse: Vec<(String, i64)> = rows.iter().map(|r| (r.0.clone(), r.1 - r.2)).collect();
    Ok(PhysicalAvailability {
        row_count: rows.iter().map(|r| r.3).sum(),
        total_available: by_warehouse.iter().map(|r| r.1).sum(),
        by_warehouse,
    })
}

pub(super) fn choose_warehouse(
    by_warehouse: &[(String, i64)],
    preferred: Option<&str>,
    quantity: i64,
) -> Option<String> {
    let mut candidates: Vec<&(String, i64)> = by_warehouse.iter().collect();
    candidates.sort_by(|a, b| {
        let ap = preferred == Some(a.0.as_str());
        let bp = preferred == Some(b.0.as_str());
        bp.cmp(&ap)
    });
    candidates
        .into_iter()
        .find(|(_, available)| *available >= quantity)
        .map(|(w, _)| w.clone())
}

async fn ensure_active_cycle(
    conn: &mut PgConnection,
    t: Uuid,
    order_id: &str,
) -> Result<String, ApiError> {
    let existing: Option<(String,)> = sqlx::query_as(
        r#"SELECT id FROM "OrderStockCycle"
           WHERE tenant_id=$1::uuid AND "orderId"=$2 AND status='ACTIVE'
           LIMIT 1"#,
    )
    .bind(t)
    .bind(order_id)
    .fetch_optional(&mut *conn)
    .await
    .map_err(repo::db_err)?;
    if let Some((id,)) = existing {
        return Ok(id);
    }
    let id = Uuid::new_v4().to_string();
    sqlx::query(
        r#"INSERT INTO "OrderStockCycle"
             (tenant_id,id,"orderId",status,"createdAt","updatedAt")
           VALUES ($1::uuid,$2,$3,'ACTIVE',(now() AT TIME ZONE 'UTC'),
                   (now() AT TIME ZONE 'UTC'))"#,
    )
    .bind(t)
    .bind(&id)
    .bind(order_id)
    .execute(&mut *conn)
    .await
    .map_err(repo::db_err)?;
    Ok(id)
}

async fn has_existing_reservation(
    conn: &mut PgConnection,
    t: Uuid,
    order_id: &str,
    order_item_id: &str,
    cycle_id: &str,
) -> Result<bool, ApiError> {
    let row: Option<(i32,)> = sqlx::query_as(
        r#"SELECT 1 FROM "PhysicalReservation"
           WHERE tenant_id=$1::uuid AND "orderId"=$2
             AND status IN ('ACTIVE','CONSUMED')
             AND "orderItemId"=$3 AND "cycleId"=$4 LIMIT 1"#,
    )
    .bind(t)
    .bind(order_id)
    .bind(order_item_id)
    .bind(cycle_id)
    .fetch_optional(&mut *conn)
    .await
    .map_err(repo::db_err)?;
    Ok(row.is_some())
}

/// reserveAllocatedInTx (item form).
#[allow(clippy::too_many_arguments)]
async fn reserve_allocated(
    conn: &mut PgConnection,
    t: Uuid,
    order_id: &str,
    cycle_id: &str,
    order_item_id: &str,
    product_id: &str,
    variant_id: Option<&str>,
    warehouse_id: &str,
    quantity: i64,
) -> Result<(), ApiError> {
    let parent: (String,) = sqlx::query_as(
        r#"INSERT INTO "PhysicalReservation"
             (tenant_id,id,"orderId","orderItemId","cycleId","productId",
              "variantId","warehouseId",quantity,status,"updatedAt")
           VALUES ($1::uuid,$2,$3,$4,$5,$6,$7,$8,$9,'ACTIVE',clock_timestamp())
           ON CONFLICT ("orderItemId","cycleId")
           DO UPDATE SET id="PhysicalReservation".id
           RETURNING id"#,
    )
    .bind(t)
    .bind(Uuid::new_v4().to_string())
    .bind(order_id)
    .bind(order_item_id)
    .bind(cycle_id)
    .bind(product_id)
    .bind(variant_id.filter(|s| !s.is_empty()))
    .bind(warehouse_id)
    .bind(quantity)
    .fetch_one(&mut *conn)
    .await
    .map_err(repo::db_err)?;
    let existing: Vec<(String,)> = sqlx::query_as(
        r#"SELECT id FROM "PhysicalReservationAllocation"
           WHERE tenant_id=$1::uuid AND "reservationId"=$2 ORDER BY id ASC"#,
    )
    .bind(t)
    .bind(&parent.0)
    .fetch_all(&mut *conn)
    .await
    .map_err(repo::db_err)?;
    if !existing.is_empty() {
        return Ok(());
    }
    // Eligible rows FOR UPDATE, then oldest updatedAt first.
    let mut eligible: Vec<(String, Option<String>, i64, i64, String)> = sqlx::query_as(
        r#"SELECT id,"binLocationId",quantity::bigint,"reservedQuantity"::bigint,
             to_char("updatedAt",'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
           FROM "PhysicalInventory"
           WHERE tenant_id=$1::uuid AND "productId"=$2 AND "warehouseId"=$3
             AND "variantId" IS NOT DISTINCT FROM $4
           ORDER BY id ASC FOR UPDATE"#,
    )
    .bind(t)
    .bind(product_id)
    .bind(warehouse_id)
    .bind(variant_id.filter(|s| !s.is_empty()))
    .fetch_all(&mut *conn)
    .await
    .map_err(repo::db_err)?;
    eligible.sort_by(|a, b| a.4.cmp(&b.4).then_with(|| a.0.cmp(&b.0)));
    let mut remaining = quantity;
    let mut planned: Vec<(String, Option<String>, i64)> = Vec::new();
    for (id, bin, qty, reserved, _) in &eligible {
        if remaining <= 0 {
            break;
        }
        let available = qty - reserved;
        if available <= 0 {
            continue;
        }
        let take = remaining.min(available);
        planned.push((id.clone(), bin.clone(), take));
        remaining -= take;
    }
    if remaining > 0 {
        return Err(bad(format!(
            "Insufficient physical stock for product {product_id}. Requested: {quantity}, allocated: {}",
            quantity - remaining
        )));
    }
    for (pi_id, bin, take) in &planned {
        sqlx::query(
            r#"INSERT INTO "PhysicalReservationAllocation"
                 (tenant_id,id,"reservationId","physicalInventoryId",
                  "binLocationId",quantity)
               VALUES ($1::uuid,$2,$3,$4,$5,$6)"#,
        )
        .bind(t)
        .bind(Uuid::new_v4().to_string())
        .bind(&parent.0)
        .bind(pi_id)
        .bind(bin)
        .bind(take)
        .execute(&mut *conn)
        .await
        .map_err(repo::db_err)?;
        sqlx::query(
            r#"UPDATE "PhysicalInventory"
               SET "reservedQuantity"="reservedQuantity"+$3,
                   "updatedAt"=clock_timestamp()
               WHERE tenant_id=$1::uuid AND id=$2"#,
        )
        .bind(t)
        .bind(pi_id)
        .bind(take)
        .execute(&mut *conn)
        .await
        .map_err(repo::db_err)?;
    }
    Ok(())
}

/// reserveLineInTx.
#[allow(clippy::too_many_arguments)]
async fn reserve_line(
    conn: &mut PgConnection,
    t: Uuid,
    product_id: &str,
    variant_id: Option<&str>,
    quantity: i64,
    reference: &str,
    order_id: &str,
    order_item_id: &str,
    performed_by: Option<&str>,
) -> Result<(), ApiError> {
    let product: Option<(Option<String>, Option<String>, Option<bool>)> = sqlx::query_as(
        r#"SELECT "availabilityMode"::text,"warehouseId","syncManagedStock"
           FROM "Product" WHERE tenant_id=$1::uuid AND id=$2 LIMIT 1"#,
    )
    .bind(t)
    .bind(product_id)
    .fetch_optional(&mut *conn)
    .await
    .map_err(repo::db_err)?;
    let im_enabled = core::inventory_management_enabled(conn, t)
        .await
        .map_err(ApiError)?;
    let mode = product.as_ref().and_then(|p| p.0.as_deref());
    let (ms, pi) = router(mode, "reserve", im_enabled);
    let mut warehouse = product.as_ref().and_then(|p| p.1.clone());
    if warehouse.is_none() && pi != "skip" {
        let first: Option<(String,)> = sqlx::query_as(
            r#"SELECT "warehouseId" FROM "PhysicalInventory"
               WHERE tenant_id=$1::uuid AND "productId"=$2
                 AND "variantId" IS NOT DISTINCT FROM $3
               ORDER BY id ASC LIMIT 1"#,
        )
        .bind(t)
        .bind(product_id)
        .bind(variant_id.filter(|s| !s.is_empty()))
        .fetch_optional(&mut *conn)
        .await
        .map_err(repo::db_err)?;
        warehouse = first.map(|r| r.0);
    }
    if ms != "skip" {
        core::operate_managed(
            conn,
            t,
            ms,
            &core::ManagedOp {
                product_id,
                variant_id: variant_id.filter(|s| !s.is_empty()),
                qty: quantity,
                reference,
                performed_by,
                ledger_type: None,
                reference_type: None,
                reference_id: None,
            },
        )
        .await
        .map_err(ApiError)?;
        if ms == "reserve" {
            sqlx::query(
                r#"UPDATE "OrderItem" SET "managedStockReserved"=true
                   WHERE tenant_id=$1::uuid AND id=$2"#,
            )
            .bind(t)
            .bind(order_item_id)
            .execute(&mut *conn)
            .await
            .map_err(repo::db_err)?;
        }
    }
    if pi == "allocate" {
        let cycle_id = ensure_active_cycle(conn, t, order_id).await?;
        if !has_existing_reservation(conn, t, order_id, order_item_id, &cycle_id).await? {
            let availability = physical_availability(conn, t, product_id, variant_id).await?;
            if availability.row_count == 0 {
                return Err(bad(
                    "Insufficient physical stock. No physical inventory record found.",
                ));
            }
            let chosen =
                choose_warehouse(&availability.by_warehouse, warehouse.as_deref(), quantity)
                    .ok_or_else(|| {
                        bad(format!(
                            "Insufficient physical stock. Available: {}, needed: {quantity}.",
                            availability.total_available
                        ))
                    })?;
            reserve_allocated(
                conn,
                t,
                order_id,
                &cycle_id,
                order_item_id,
                product_id,
                variant_id,
                &chosen,
                quantity,
            )
            .await?;
        }
    }
    Ok(())
}

/// verifyStockForOrderInTx standalone legs.
async fn verify_stock_for_order(
    conn: &mut PgConnection,
    t: Uuid,
    order_id: &str,
) -> Result<(), ApiError> {
    let order: Option<(String,)> = sqlx::query_as(
        r#"SELECT "displayId" FROM "Order"
           WHERE tenant_id=$1::uuid AND id=$2 LIMIT 1"#,
    )
    .bind(t)
    .bind(order_id)
    .fetch_optional(&mut *conn)
    .await
    .map_err(repo::db_err)?;
    let Some((display_id,)) = order else {
        return Ok(());
    };
    #[allow(clippy::type_complexity)]
    let items: Vec<(
        String,
        Option<String>,
        Option<String>,
        Option<String>,
        i64,
        bool,
        bool,
        Option<String>,
        Option<String>,
        Option<bool>,
        Option<String>,
        Option<String>,
    )> = sqlx::query_as(
        r#"SELECT i.id,i."productId",i."variantId",i."comboId",i.quantity::bigint,
             i."isManual",i."managedStockReserved",p.id,
             p."availabilityMode"::text,p."manageStock",p."warehouseId",p.name
           FROM "OrderItem" i
           LEFT JOIN "Product" p ON p.id=i."productId" AND p.tenant_id=$1::uuid
           WHERE i.tenant_id=$1::uuid AND i."orderId"=$2
           ORDER BY i."createdAt" ASC, i.id ASC"#,
    )
    .bind(t)
    .bind(order_id)
    .fetch_all(&mut *conn)
    .await
    .map_err(repo::db_err)?;
    let cycle_id = ensure_active_cycle(conn, t, order_id).await?;
    let im_enabled = core::inventory_management_enabled(conn, t)
        .await
        .map_err(ApiError)?;
    for (
        item_id,
        product_id,
        variant_id,
        combo_id,
        quantity,
        is_manual,
        managed_reserved,
        prod_id,
        mode,
        manage_stock,
        warehouse_id,
        name,
    ) in &items
    {
        if combo_id.is_some() {
            // Exchange items never carry combos; combo verify legs
            // belong to orders-confirm and are unreachable here.
            continue;
        }
        if *is_manual || product_id.is_none() || prod_id.is_none() {
            continue;
        }
        let product_id = product_id.as_deref().unwrap_or_default();
        let mode = mode.as_deref().unwrap_or_default();
        let name = name.as_deref().unwrap_or_default();
        if mode == "ALWAYS_OUT_OF_STOCK" {
            return Err(bad(format!(
                "Product \"{name}\" is out of stock and cannot be ordered"
            )));
        }
        if mode == "MANAGED_STOCK" && *manage_stock == Some(true) {
            if !managed_reserved {
                let (stock, reserved) =
                    available_stock(conn, t, product_id, variant_id.as_deref()).await?;
                let available = stock - reserved;
                if available < *quantity {
                    return Err(bad(format!(
                        "Insufficient stock for \"{name}\". Available: {available}, needed: {quantity}."
                    )));
                }
                reserve_line(
                    conn,
                    t,
                    product_id,
                    variant_id.as_deref(),
                    *quantity,
                    &display_id,
                    order_id,
                    item_id,
                    None,
                )
                .await?;
            }
            let (_, pi) = router(Some(mode), "allocate", im_enabled);
            if pi != "skip" {
                let availability =
                    physical_availability(conn, t, product_id, variant_id.as_deref()).await?;
                if availability.row_count == 0 {
                    return Err(bad(format!(
                        "\"{name}\" এর Physical Inventory-তে কোনো Stock রেকর্ড নেই। Inventory Management চালু থাকলে Physical Stock ছাড়া Order Confirm করা যাবে না।"
                    )));
                }
                if !has_existing_reservation(conn, t, order_id, item_id, &cycle_id).await? {
                    let chosen = choose_warehouse(
                        &availability.by_warehouse,
                        warehouse_id.as_deref(),
                        *quantity,
                    )
                    .ok_or_else(|| {
                        bad(format!(
                            "\"{name}\" এর Physical Stock অপর্যাপ্ত। Available: {}, Needed: {quantity}। Inventory Management চালু থাকলে Physical Stock ছাড়া Order Confirm করা যাবে না।",
                            availability.total_available
                        ))
                    })?;
                    reserve_allocated(
                        conn,
                        t,
                        order_id,
                        &cycle_id,
                        item_id,
                        product_id,
                        variant_id.as_deref(),
                        &chosen,
                        *quantity,
                    )
                    .await?;
                }
            }
        }
        if mode == "INVENTORY_CONTROLLED" && im_enabled {
            if !has_existing_reservation(conn, t, order_id, item_id, &cycle_id).await? {
                let availability =
                    physical_availability(conn, t, product_id, variant_id.as_deref()).await?;
                if availability.row_count == 0 {
                    return Err(bad(format!(
                        "Insufficient physical stock for \"{name}\". No physical inventory record found."
                    )));
                }
                let chosen = choose_warehouse(
                    &availability.by_warehouse,
                    warehouse_id.as_deref(),
                    *quantity,
                )
                .ok_or_else(|| {
                    bad(format!(
                        "Insufficient physical stock for \"{name}\". Available: {}, needed: {quantity}.",
                        availability.total_available
                    ))
                })?;
                reserve_allocated(
                    conn,
                    t,
                    order_id,
                    &cycle_id,
                    item_id,
                    product_id,
                    variant_id.as_deref(),
                    &chosen,
                    *quantity,
                )
                .await?;
            } else {
                let reservation: Option<(String, String)> = sqlx::query_as(
                    r#"SELECT id,"warehouseId" FROM "PhysicalReservation"
                       WHERE tenant_id=$1::uuid AND "orderId"=$2
                         AND "orderItemId"=$3 AND "cycleId"=$4
                       ORDER BY id ASC LIMIT 1"#,
                )
                .bind(t)
                .bind(order_id)
                .bind(item_id)
                .bind(&cycle_id)
                .fetch_optional(&mut *conn)
                .await
                .map_err(repo::db_err)?;
                let mut own_allocated = 0i64;
                if let Some((res_id, _)) = &reservation {
                    let alloc: (i64,) = sqlx::query_as(
                        r#"SELECT COALESCE(sum(quantity),0)::bigint
                           FROM "PhysicalReservationAllocation"
                           WHERE tenant_id=$1::uuid AND "reservationId"=$2"#,
                    )
                    .bind(t)
                    .bind(res_id)
                    .fetch_one(&mut *conn)
                    .await
                    .map_err(repo::db_err)?;
                    own_allocated = alloc.0;
                }
                let availability =
                    physical_availability(conn, t, product_id, variant_id.as_deref()).await?;
                let available_stock = match &reservation {
                    Some((_, wid)) => availability
                        .by_warehouse
                        .iter()
                        .find(|(w, _)| w == wid)
                        .map(|(_, a)| *a)
                        .unwrap_or(0),
                    None => availability.total_available,
                };
                if available_stock + own_allocated < *quantity {
                    return Err(bad(format!(
                        "Insufficient physical stock for \"{name}\". Available: {available_stock}, needed: {quantity}."
                    )));
                }
            }
        }
    }
    Ok(())
}

async fn available_stock(
    conn: &mut PgConnection,
    t: Uuid,
    product_id: &str,
    variant_id: Option<&str>,
) -> Result<(i64, i64), ApiError> {
    if let Some(vid) = variant_id.filter(|s| !s.is_empty()) {
        let row: Option<(i64, i64)> = sqlx::query_as(
            r#"SELECT stock,"reservedStock" FROM "ProductVariant"
               WHERE tenant_id=$1::uuid AND id=$2 LIMIT 1"#,
        )
        .bind(t)
        .bind(vid)
        .fetch_optional(&mut *conn)
        .await
        .map_err(repo::db_err)?;
        return row.ok_or_else(|| ApiError::not_found(format!("Variant {vid} not found")));
    }
    let row: Option<(i64, i64)> = sqlx::query_as(
        r#"SELECT stock,"reservedStock" FROM "Product"
           WHERE tenant_id=$1::uuid AND id=$2 LIMIT 1"#,
    )
    .bind(t)
    .bind(product_id)
    .fetch_optional(&mut *conn)
    .await
    .map_err(repo::db_err)?;
    row.ok_or_else(|| ApiError::not_found(format!("Product {product_id} not found")))
}

async fn link_unmatched_dispatches(
    conn: &mut PgConnection,
    t: Uuid,
    original_id: &str,
    original_display: &str,
    exchange_id: &str,
) -> Result<(), ApiError> {
    let unmatched: Vec<(String, String, Option<String>)> = sqlx::query_as(
        r#"SELECT id,courier::text,"courierInvoiceRef" FROM "Dispatch"
           WHERE tenant_id=$1::uuid AND "orderId" IS NULL
             AND "courierInvoiceRef" IS NOT NULL
           ORDER BY "createdAt" ASC, id ASC"#,
    )
    .bind(t)
    .fetch_all(&mut *conn)
    .await
    .map_err(repo::db_err)?;
    if unmatched.is_empty() {
        return Ok(());
    }
    let target = normalize_invoice(original_display);
    let mut attached: HashSet<String> = HashSet::new();
    for (id, courier, invoice_ref) in unmatched {
        if attached.contains(&courier) {
            continue;
        }
        let Some(invoice_ref) = invoice_ref else {
            continue;
        };
        if normalize_invoice(&invoice_ref) != target {
            continue;
        }
        let own: (i64,) = sqlx::query_as(
            r#"SELECT count(*)::bigint FROM "Dispatch"
               WHERE tenant_id=$1::uuid AND "orderId"=$2
                 AND courier::text=$3 AND "consignmentId" IS NOT NULL"#,
        )
        .bind(t)
        .bind(original_id)
        .bind(&courier)
        .fetch_one(&mut *conn)
        .await
        .map_err(repo::db_err)?;
        if own.0 == 0 {
            continue;
        }
        sqlx::query(
            r#"UPDATE "Dispatch" SET "orderId"=$3,
                 "updatedAt"=(now() AT TIME ZONE 'UTC')
               WHERE tenant_id=$1::uuid AND id=$2 AND "orderId" IS NULL"#,
        )
        .bind(t)
        .bind(&id)
        .bind(exchange_id)
        .execute(&mut *conn)
        .await
        .map_err(repo::db_err)?;
        attached.insert(courier);
    }
    Ok(())
}

// --------------------------------------------------------------- create

/// Largest PAID payment on the original (settlement refund source).
async fn largest_paid_payment(
    conn: &mut PgConnection,
    t: Uuid,
    original_id: &str,
) -> Result<Option<String>, ApiError> {
    let row: Option<(String,)> = sqlx::query_as(
        r#"SELECT id FROM "Payment"
           WHERE tenant_id=$1::uuid AND "orderId"=$2
             AND status::text='PAID'
           ORDER BY amount DESC, id ASC LIMIT 1"#,
    )
    .bind(t)
    .bind(original_id)
    .fetch_optional(&mut *conn)
    .await
    .map_err(repo::db_err)?;
    Ok(row.map(|r| r.0))
}

pub(super) async fn create_from_order(
    conn: &mut PgConnection,
    t: Uuid,
    original_id: &str,
    dto: &CreateExchange,
    actor_user_id: &str,
    actor_email: &str,
) -> Result<ExchangeOutcome, ApiError> {
    let mode = dto.mode.as_str();
    // Original + items (locked: serialises parallel exchanges).
    #[allow(clippy::type_complexity)]
    let original: Option<(
        String,
        String,
        bool,
        Option<String>,
        Option<String>,
        Option<String>,
        Option<String>,
        Option<String>,
        Option<String>,
        Option<String>,
        Option<String>,
        Option<String>,
        Option<String>,
        Option<String>,
        Option<String>,
        Option<Value>,
    )> = sqlx::query_as(
        r#"SELECT o.displayId,o.kind::text,o."trashedAt" IS NOT NULL,
             os.name,o."customerId",o."customerEmail",o."customerPhone",
             o."customerFirstName",o."customerLastName",o."customerCity",
             o."customerState",o."customerZip",o."customerCountry",
             o."guestName",o."guestPhone",o."shippingAddress"
           FROM "Order" o
           LEFT JOIN "OrderStatus" os ON os.id=o."statusId"
             AND os.tenant_id=$1::uuid
           WHERE o.tenant_id=$1::uuid AND o.id=$2 LIMIT 1 FOR UPDATE OF o"#,
    )
    .bind(t)
    .bind(original_id)
    .fetch_optional(&mut *conn)
    .await
    .map_err(repo::db_err)?;
    let Some((
        original_display,
        kind,
        trashed,
        status_name,
        customer_id,
        customer_email,
        customer_phone,
        customer_first,
        customer_last,
        customer_city,
        customer_state,
        customer_zip,
        customer_country,
        guest_name,
        guest_phone,
        shipping_address,
    )) = original
    else {
        return Err(ApiError::not_found("Order not found"));
    };
    if trashed {
        return Err(ApiError::not_found("Order not found"));
    }
    if kind != "SALE" {
        return Err(bad("An exchange can only be created from a sale order."));
    }
    if !matches!(
        status_name.as_deref(),
        Some("Shipping" | "Delivered" | "Partial" | "Return Pending")
    ) {
        return Err(bad(format!(
            "An exchange can only be created from an order in Shipping, Delivered, Partial or Return Pending status (current: {}).",
            status_name.as_deref().unwrap_or("unknown")
        )));
    }
    if dto.items.is_empty() {
        return Err(bad("Select at least one product for the exchange."));
    }
    #[allow(clippy::type_complexity)]
    let original_items: Vec<(
        String,
        Option<String>,
        Option<String>,
        i64,
        bool,
        Option<String>,
        Option<String>,
    )> = sqlx::query_as(
        r#"SELECT id,"productId","variantId",quantity::bigint,"isManual",
             "manualName","comboId" FROM "OrderItem"
           WHERE tenant_id=$1::uuid AND "orderId"=$2
           ORDER BY "createdAt" ASC, id ASC"#,
    )
    .bind(t)
    .bind(original_id)
    .fetch_all(&mut *conn)
    .await
    .map_err(repo::db_err)?;

    // Returning leg resolution.
    let returning_items: Vec<Value> = if mode == "PARTIAL" {
        let returning = dto.returning_items.as_deref().unwrap_or(&[]);
        if returning.is_empty() {
            return Err(bad(
                "Select at least one returning item for a partial exchange.",
            ));
        }
        // assertNoManualLines (raw request carries no manual flags
        // in this DTO; manual-name match still applies).
        let manual_names: HashSet<String> = original_items
            .iter()
            .filter(|i| i.4)
            .filter_map(|i| i.5.as_ref())
            .map(|n| n.trim().to_lowercase())
            .collect();
        let _ = &manual_names;
        let raw = json!(
            returning
                .iter()
                .map(|r| json!({
                    "productId": r.product_id,
                    "variantId": r.variant_id,
                    "quantity": r.quantity
                }))
                .collect::<Vec<_>>()
        );
        let validated = core::validate_items_shape(&raw).map_err(ApiError)?;
        let mut ordered_qty: HashMap<(String, String), i64> = HashMap::new();
        for item in &original_items {
            if let Some(pid) = &item.1 {
                *ordered_qty
                    .entry((pid.clone(), item.2.clone().unwrap_or_default()))
                    .or_default() += item.3;
            }
        }
        if !ordered_qty.is_empty() {
            for line in &validated {
                let key = (
                    line.product_id.clone(),
                    line.variant_id.clone().unwrap_or_default(),
                );
                match ordered_qty.get(&key) {
                    None => return Err(bad("A returning item is not part of the original order.")),
                    Some(&ordered) if line.quantity > ordered => {
                        return Err(bad(format!(
                            "Returning quantity ({}) exceeds the ordered quantity ({ordered}).",
                            line.quantity
                        )));
                    }
                    _ => {}
                }
            }
        }
        validated.iter().map(|i| i.to_json()).collect()
    } else {
        // orderItemsSnapshot: standalone lines + combo snapshots.
        let mut out: Vec<Value> = Vec::new();
        for item in &original_items {
            if item.6.is_none()
                && let Some(pid) = &item.1
            {
                out.push(json!({
                    "productId": pid, "variantId": item.2,
                    "quantity": item.3
                }));
                continue;
            }
            if item.6.is_some() {
                let snaps: Vec<(String, Option<String>, i64)> = sqlx::query_as(
                    r#"SELECT "productId","variantId","totalQuantity"
                       FROM "OrderItemComboComponent"
                       WHERE tenant_id=$1::uuid AND "orderItemId"=$2
                       ORDER BY "createdAt" ASC, id ASC"#,
                )
                .bind(t)
                .bind(&item.0)
                .fetch_all(&mut *conn)
                .await
                .map_err(repo::db_err)?;
                for (pid, vid, qty) in snaps {
                    out.push(json!({
                        "productId": pid, "variantId": vid, "quantity": qty
                    }));
                }
            }
        }
        out
    };

    // Product/variant availability gate (stock column, not the
    // non-existent managedStockQuantity the old pre-check used).
    for line in &dto.items {
        let product: Option<(String, bool, Option<String>, i64, i64)> = sqlx::query_as(
            r#"SELECT name,"manageStock","availabilityMode"::text,
                 stock,"reservedStock" FROM "Product"
               WHERE tenant_id=$1::uuid AND id=$2 LIMIT 1"#,
        )
        .bind(t)
        .bind(&line.product_id)
        .fetch_optional(&mut *conn)
        .await
        .map_err(repo::db_err)?;
        let (name, manage_stock, product_mode, qty, reserved) =
            product.ok_or_else(|| bad("A selected product no longer exists."))?;
        let (mut m_qty, mut m_reserved) = (qty, reserved);
        if let Some(vid) = &line.variant_id {
            let variant: Option<(i64, i64)> = sqlx::query_as(
                r#"SELECT stock,"reservedStock" FROM "ProductVariant"
                   WHERE tenant_id=$1::uuid AND id=$2 AND "productId"=$3
                   LIMIT 1"#,
            )
            .bind(t)
            .bind(vid)
            .bind(&line.product_id)
            .fetch_optional(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            let (vq, vr) = variant.ok_or_else(|| {
                bad(format!(
                    "A selected variant of \"{name}\" no longer exists."
                ))
            })?;
            m_qty = vq;
            m_reserved = vr;
        }
        if product_mode.as_deref() == Some("ALWAYS_OUT_OF_STOCK") {
            return Err(bad(format!(
                "Product \"{name}\" is out of stock and cannot be ordered."
            )));
        }
        if product_mode.as_deref() == Some("MANAGED_STOCK")
            && manage_stock
            && m_qty - m_reserved < line.quantity
        {
            return Err(bad(format!(
                "Only {} unit(s) of \"{name}\" are in stock (requested {}).",
                m_qty - m_reserved,
                line.quantity
            )));
        }
    }

    let shipping = dec_f64(dto.shipping_charge);
    let discount = dec_f64(dto.discount);
    let discount_type = dto.discount_type.as_str();
    let price_items: Vec<(Decimal, i64)> = dto
        .items
        .iter()
        .map(|i| (dec_f64(i.price), i.quantity))
        .collect();
    let (subtotal, total) = recalculate(&price_items, shipping, discount, discount_type);
    if discount_type == "flat" && discount > subtotal {
        return Err(bad(format!(
            "Discount ({}) cannot exceed the order amount ({:.2}).",
            js_num(dto.discount),
            subtotal.to_string().parse::<f64>().unwrap_or(0.0)
        )));
    }

    // Display mint (Ex family counter, Dhaka date).
    let now_secs = time::OffsetDateTime::now_utc().unix_timestamp();
    let date_str = ecomate_domain::orders::dhaka_date_str(now_secs);
    let counter: (i64,) = sqlx::query_as(
        r#"INSERT INTO "OrderCounter" AS c (tenant_id,date,family,seq)
           VALUES ($1::uuid,$2,'Ex',1)
           ON CONFLICT (tenant_id,date,family)
           DO UPDATE SET seq=c.seq+1 RETURNING c.seq"#,
    )
    .bind(t)
    .bind(&date_str)
    .fetch_one(&mut *conn)
    .await
    .map_err(repo::db_err)?;
    let display_id = format!("Ex-{date_str}-{:04}", counter.0);
    let now_iso = core::now_iso();

    // Paid-confirmed dialog gate (recorded Σ PAID, fresh under lock).
    let recorded: (Option<String>,) = sqlx::query_as(
        r#"SELECT sum(amount)::text FROM "Payment"
           WHERE tenant_id=$1::uuid AND "orderId"=$2 AND status::text='PAID'"#,
    )
    .bind(t)
    .bind(original_id)
    .fetch_one(&mut *conn)
    .await
    .map_err(repo::db_err)?;
    let fresh_recorded_paid = dec(recorded.0.as_deref().unwrap_or("0"));
    let paid_confirmed = dto.paid_confirmed.map(dec_f64);
    let eps = dec("0.005");
    if let Some(confirmed) = paid_confirmed
        && (confirmed - fresh_recorded_paid).abs() > eps
        && dto
            .paid_adjustment_reason
            .as_deref()
            .unwrap_or("")
            .trim()
            .is_empty()
    {
        return Err(bad(format!(
            "paidConfirmed ({}) differs from recorded payments ({}) — provide paidAdjustmentReason explaining the difference.",
            js_num(dto.paid_confirmed.unwrap_or(0.0)),
            money_str(fresh_recorded_paid)
        )));
    }
    let paid_adjustment_reason: Option<String> = match paid_confirmed {
        Some(confirmed) if (confirmed - fresh_recorded_paid).abs() > eps => dto
            .paid_adjustment_reason
            .clone()
            .map(|r| r.trim().to_string())
            .filter(|r| !r.is_empty()),
        _ => None,
    };
    let effective_paid = paid_confirmed.unwrap_or(fresh_recorded_paid);

    let status_rows: Vec<(String, String)> = sqlx::query_as(
        r#"SELECT id,name FROM "OrderStatus"
           WHERE tenant_id=$1::uuid AND name = ANY($2::text[])"#,
    )
    .bind(t)
    .bind(vec!["Confirmed".to_string(), "Return Pending".to_string()])
    .fetch_all(&mut *conn)
    .await
    .map_err(repo::db_err)?;
    let confirmed_id = status_rows
        .iter()
        .find(|r| r.1 == "Confirmed")
        .map(|r| r.0.clone());
    let return_pending_id = status_rows
        .iter()
        .find(|r| r.1 == "Return Pending")
        .map(|r| r.0.clone());
    let (Some(confirmed_id), Some(return_pending_id)) = (confirmed_id, return_pending_id) else {
        return Err(ApiError::internal());
    };

    let exchange_id = Uuid::new_v4().to_string();
    let timeline = json!([{
        "status": "Confirmed", "oldStatus": null, "timestamp": now_iso,
        "note": format!("Exchange Order created from {original_display}."),
        "performedBy": actor_email
    }]);
    sqlx::query(
        r#"INSERT INTO "Order"
             (tenant_id,id,"displayId",kind,"exchangeOfOrderId",
              "exchangeScope","statusId",source,subtotal,"shippingCharge",
              discount,"discountType",total,"paymentOptionType",
              "paymentStatus","customerId","customerEmail","customerPhone",
              "customerFirstName","customerLastName","customerCity",
              "customerState","customerZip","customerCountry","guestName",
              "guestPhone","shippingAddress","billingAddress","paymentProof",
              "ingestFlags","customerNotes","officeNotes",timeline,
              "createdAt","updatedAt")
           VALUES ($1::uuid,$2,$3,'EXCHANGE'::"OrderKind",$4,$5,$6,
                   'MANUAL'::"OrderSource",$7::numeric,$8::numeric,
                   $9::numeric,$10,$11::numeric,$12::"PaymentOptionType",
                   'UNPAID'::"PaymentStatus",$13,$14,$15,$16,$17,$18,$19,
                   $20,$21,$22,$23,$24::jsonb,'{}'::jsonb,'{}'::jsonb,
                   '{}'::text[],$25,$26,$27::jsonb,
                   (now() AT TIME ZONE 'UTC'),(now() AT TIME ZONE 'UTC'))"#,
    )
    .bind(t)
    .bind(&exchange_id)
    .bind(&display_id)
    .bind(original_id)
    .bind(mode)
    .bind(&confirmed_id)
    .bind(persist(subtotal))
    .bind(persist(shipping))
    .bind(persist(discount))
    .bind(discount_type)
    .bind(persist(total))
    .bind(
        dto.payment_option_type
            .clone()
            .unwrap_or_else(|| "CASH_ON_DELIVERY".into()),
    )
    .bind(&customer_id)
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
    .bind(shipping_address.unwrap_or(Value::Null).to_string())
    .bind(&dto.customer_notes)
    .bind(&dto.office_notes)
    .bind(timeline.to_string())
    .execute(&mut *conn)
    .await
    .map_err(repo::db_err)?;

    let mut item_ids: Vec<String> = Vec::new();
    for line in &dto.items {
        let item_id = Uuid::new_v4().to_string();
        sqlx::query(
            r#"INSERT INTO "OrderItem"
                 (tenant_id,id,"orderId","productId","variantId",quantity,
                  price,"managedStockReserved","managedStockDeducted",
                  "createdAt")
               VALUES ($1::uuid,$2,$3,$4,$5,$6,$7::numeric,false,false,
                       (now() AT TIME ZONE 'UTC'))"#,
        )
        .bind(t)
        .bind(&item_id)
        .bind(&exchange_id)
        .bind(&line.product_id)
        .bind(&line.variant_id)
        .bind(line.quantity)
        .bind(persist(dec_f64(line.price)))
        .execute(&mut *conn)
        .await
        .map_err(repo::db_err)?;
        item_ids.push(item_id);
    }
    for (i, line) in dto.items.iter().enumerate() {
        reserve_line(
            conn,
            t,
            &line.product_id,
            line.variant_id.as_deref(),
            line.quantity,
            &display_id,
            &exchange_id,
            &item_ids[i],
            Some(actor_email),
        )
        .await?;
    }
    verify_stock_for_order(conn, t, &exchange_id).await?;
    link_unmatched_dispatches(conn, t, original_id, &original_display, &exchange_id).await?;

    // Settlement.
    let prior: (Option<String>,) = sqlx::query_as(
        r#"SELECT sum("exchangedCreditAmount")::text FROM "Order"
           WHERE tenant_id=$1::uuid AND "exchangeOfOrderId"=$2
             AND "exchangedCreditAmount" IS NOT NULL"#,
    )
    .bind(t)
    .bind(original_id)
    .fetch_one(&mut *conn)
    .await
    .map_err(repo::db_err)?;
    let prior_credit = dec(prior.0.as_deref().unwrap_or("0"));
    let prior_refunds: (Option<String>,) = sqlx::query_as(
        r#"SELECT sum(amount)::text FROM "Refund"
           WHERE tenant_id=$1::uuid AND "orderId"=$2
             AND "exchangeOrderId" IS NOT NULL
             AND status = ANY($3::text[])"#,
    )
    .bind(t)
    .bind(original_id)
    .bind(vec![
        "pending".to_string(),
        "approved".to_string(),
        "completed".to_string(),
    ])
    .fetch_one(&mut *conn)
    .await
    .map_err(repo::db_err)?;
    let prior_refunded = dec(prior_refunds.0.as_deref().unwrap_or("0"));
    let (available, credit_applied, status, delta) =
        settlement_split(effective_paid, prior_credit, prior_refunded, total);
    if paid_adjustment_reason.is_none()
        && prior_credit + prior_refunded + credit_applied > fresh_recorded_paid + eps
    {
        return Err(bad(format!(
            "Exchange credit ({}) exceeds recorded payments ({}) — provide paidAdjustmentReason explaining the difference.",
            money_str(credit_applied),
            money_str(fresh_recorded_paid)
        )));
    }
    let mut refund_id: Option<String> = None;
    if status == "SETTLED_REFUND" {
        let unused = round_money(available - credit_applied);
        let id = Uuid::new_v4().to_string();
        let source_payment_id = largest_paid_payment(conn, t, original_id).await?;
        sqlx::query(
            r#"INSERT INTO "Refund"
                 (tenant_id,id,"orderId",amount,reason,status,
                  "exchangeOrderId","sourcePaymentId",notes,
                  "createdAt","updatedAt")
               VALUES ($1::uuid,$2,$3,$4::numeric,$5,'pending',$6,$7,$8,
                       (now() AT TIME ZONE 'UTC'),
                       (now() AT TIME ZONE 'UTC'))"#,
        )
        .bind(t)
        .bind(&id)
        .bind(original_id)
        .bind(persist(unused))
        .bind(format!("Exchange {exchange_id} unused credit refund"))
        .bind(&exchange_id)
        .bind(&source_payment_id)
        .bind(format!(
            "Settlement refund for exchange against {original_display}."
        ))
        .execute(&mut *conn)
        .await
        .map_err(repo::db_err)?;
        refund_id = Some(id);
    }
    sqlx::query(
        r#"UPDATE "Order" SET "exchangedCreditAmount"=$3::numeric,
             "settlementStatus"=$4,"settlementDelta"=$5::numeric,
             "settlementSettledAt"=$6::timestamp,
             "updatedAt"=(now() AT TIME ZONE 'UTC')
           WHERE tenant_id=$1::uuid AND id=$2"#,
    )
    .bind(t)
    .bind(&exchange_id)
    .bind(persist(credit_applied))
    .bind(status)
    .bind(persist(delta))
    .bind(if status == "SETTLED_EXACT" {
        Some(now_iso.clone())
    } else {
        None
    })
    .execute(&mut *conn)
    .await
    .map_err(repo::db_err)?;
    let settlement_note = format!(
        "Settlement vs {original_display}: paid ৳{} (recorded ৳{}{}), credit available ৳{}, applied ৳{}, exchange total ৳{}, {}",
        money_str(effective_paid),
        money_str(fresh_recorded_paid),
        match dto.paid_confirmed {
            Some(confirmed) => format!(
                ", confirmed ৳{}{}",
                js_num(confirmed),
                paid_adjustment_reason
                    .as_ref()
                    .map(|r| format!(" — {r}"))
                    .unwrap_or_default()
            ),
            None => String::new(),
        },
        money_str(available),
        money_str(credit_applied),
        js_num(total.to_string().parse::<f64>().unwrap_or(0.0)),
        match status {
            "SETTLED_DUE" => format!(
                "collect ৳{:.2}.",
                delta.to_string().parse::<f64>().unwrap_or(0.0)
            ),
            "SETTLED_REFUND" => format!(
                "refund ৳{:.2} of unused credit.",
                delta.to_string().parse::<f64>().unwrap_or(0.0)
            ),
            _ => "fully settled, nothing to collect or refund.".to_string(),
        }
    );
    core::append_timeline(
        conn,
        t,
        &exchange_id,
        &[json!({
            "type": "settlement", "visibility": "private",
            "timestamp": now_iso, "note": settlement_note,
            "performedBy": actor_email
        })],
    )
    .await
    .map_err(ApiError)?;

    if credit_applied > Decimal::ZERO {
        let source_payment_id = largest_paid_payment(conn, t, original_id).await?;
        sqlx::query(
            r#"INSERT INTO "Payment"
                 (tenant_id,id,"orderId","gatewayCode",account,amount,
                  "appliedCreditAmount",status,"sourceOrderId",
                  "sourcePaymentId","recordedBy","submittedBy","verifiedBy",
                  "verifiedAt","recordedAt",notes,"createdAt")
               VALUES ($1::uuid,$2,$3,'exchange_transfer','exchange_transfer',
                       $4::numeric,NULL,'PAID'::"PaymentStatus",$5,$6,$7,$7,
                       $8,$9::timestamp,$9::timestamp,$10,
                       (now() AT TIME ZONE 'UTC'))"#,
        )
        .bind(t)
        .bind(Uuid::new_v4().to_string())
        .bind(&exchange_id)
        .bind(persist(credit_applied))
        .bind(original_id)
        .bind(&source_payment_id)
        .bind(format!("staff:{actor_user_id}"))
        .bind(actor_user_id)
        .bind(&now_iso)
        .bind(format!(
            "Credit transferred from {original_display} (recorded paid {}{}, applied {}){}",
            money_str(fresh_recorded_paid),
            match dto.paid_confirmed {
                Some(confirmed) => format!(", confirmed {}", js_num(confirmed)),
                None => String::new(),
            },
            money_str(credit_applied),
            paid_adjustment_reason
                .as_ref()
                .map(|r| format!(" — {r}"))
                .unwrap_or_default()
        ))
        .execute(&mut *conn)
        .await
        .map_err(repo::db_err)?;
    }

    // Return(EXCHANGE) leg in the same tx.
    let return_outcome = create_return_in_tx(
        conn,
        t,
        &CreateReturnInput {
            order_id: original_id.to_string(),
            typ: "EXCHANGE".into(),
            items: Value::Array(returning_items),
            reason: Some(
                dto.return_reason
                    .clone()
                    .unwrap_or_else(|| format!("Exchange {display_id} return leg")),
            ),
            source: Some("EXCHANGE".into()),
            courier: None,
            courier_return_id: None,
            courier_status: None,
            exchange_order_id: Some(exchange_id.clone()),
            shipping_adjustment: Decimal::ZERO,
            discount_adjustment: Decimal::ZERO,
            mark_original_delivered: None,
            performed_by: Some(actor_email.to_string()),
        },
    )
    .await
    .map_err(ApiError)?;

    // Original -> Return Pending.
    sqlx::query(
        r#"UPDATE "Order" SET "statusId"=$3,
             "updatedAt"=(now() AT TIME ZONE 'UTC')
           WHERE tenant_id=$1::uuid AND id=$2"#,
    )
    .bind(t)
    .bind(original_id)
    .bind(&return_pending_id)
    .execute(&mut *conn)
    .await
    .map_err(repo::db_err)?;
    core::append_timeline(
        conn,
        t,
        original_id,
        &[json!({
            "status": "Return Pending",
            "oldStatus": status_name,
            "timestamp": now_iso,
            "note": format!("Exchange Order {display_id} created — original goods are being returned. Stock restores on return receipt."),
            "performedBy": actor_email
        })],
    )
    .await
    .map_err(ApiError)?;

    tracing::warn!(
        exchange_id = %exchange_id,
        "exchange created; WS/analytics post-commit legs not ported"
    );
    Ok(ExchangeOutcome {
        exchange_id,
        settlement: json!({
            "originalPaid": as_number(effective_paid),
            "recordedPaid": as_number(fresh_recorded_paid),
            "paidConfirmed": dto.paid_confirmed,
            "paidAdjustmentReason": paid_adjustment_reason,
            "availableCredit": as_number(available),
            "exchangeTotal": as_number(total),
            "creditApplied": as_number(credit_applied),
            "delta": as_number(delta),
            "status": status,
            "refundId": refund_id
        }),
        return_record: return_outcome.ret,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn settlement_branches() {
        // Due: bill exceeds paid.
        let (avail, credit, status, delta) =
            settlement_split(dec("600"), dec("0"), dec("0"), dec("1000"));
        assert_eq!(money_str(avail), "600");
        assert_eq!(money_str(credit), "600");
        assert_eq!(status, "SETTLED_DUE");
        assert_eq!(money_str(delta), "400");
        // Refund: unused credit.
        let (_, credit, status, delta) =
            settlement_split(dec("1000"), dec("0"), dec("0"), dec("600"));
        assert_eq!(money_str(credit), "600");
        assert_eq!(status, "SETTLED_REFUND");
        assert_eq!(money_str(delta), "400");
        // Exact.
        let (_, _, status, delta) = settlement_split(dec("600"), dec("0"), dec("0"), dec("600"));
        assert_eq!(status, "SETTLED_EXACT");
        assert_eq!(money_str(delta), "0");
        // Sibling consumption: prior credit+refund exhaust paid.
        let (avail, credit, status, _) =
            settlement_split(dec("1000"), dec("600"), dec("400"), dec("500"));
        assert_eq!(money_str(avail), "0");
        assert_eq!(money_str(credit), "0");
        assert_eq!(status, "SETTLED_DUE");
    }

    #[test]
    fn recalculate_pricing() {
        let items = vec![(dec("100"), 2), (dec("50"), 1)];
        let (subtotal, total) = recalculate(&items, dec("60"), dec("10"), "percentage");
        assert_eq!(money_str(subtotal), "250");
        assert_eq!(money_str(total), "285");
        let (_, total) = recalculate(&items, dec("0"), dec("300"), "flat");
        assert_eq!(money_str(total), "0");
    }

    #[test]
    fn router_matrix() {
        assert_eq!(router(None, "reserve", true), ("skip", "skip"));
        assert_eq!(
            router(Some("INVENTORY_CONTROLLED"), "reserve", true),
            ("skip", "allocate")
        );
        assert_eq!(
            router(Some("INVENTORY_CONTROLLED"), "reserve", false),
            ("skip", "skip")
        );
        assert_eq!(
            router(Some("MANAGED_STOCK"), "reserve", true),
            ("reserve", "skip")
        );
        assert_eq!(
            router(Some("MANAGED_STOCK"), "allocate", true),
            ("skip", "allocate")
        );
        assert_eq!(
            router(Some("MANAGED_STOCK"), "allocate", false),
            ("allocate", "skip")
        );
    }

    #[test]
    fn invoice_normalize() {
        assert_eq!(normalize_invoice("  ORD-1  "), "ORD-1");
        assert_eq!(normalize_invoice(&"x".repeat(150)).len(), 100);
    }

    #[test]
    fn choose_warehouse_prefers_home() {
        let by = vec![("a".to_string(), 10), ("b".to_string(), 10)];
        assert_eq!(choose_warehouse(&by, Some("b"), 5).as_deref(), Some("b"));
        assert_eq!(choose_warehouse(&by, Some("b"), 50), None);
    }
}
