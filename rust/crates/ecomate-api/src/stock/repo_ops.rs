//! physical-adjust item + releaseReservation (Node inventory-write).
use super::dto::ApiError;
use super::repo;
use super::repo_fifo;
use super::repo_physical::{PhysicalOp, operate_physical};
use super::repo_write::{ManagedOp, operate_managed};
use serde_json::{Value, json};
use sqlx::PgConnection;
use uuid::Uuid;

#[derive(Clone)]
pub(super) struct PhysicalAdjust {
    pub product_id: String,
    pub variant_id: Option<String>,
    pub warehouse_id: String,
    pub quantity: i64,
    pub reason: String,
    pub bin_location_id: Option<String>,
    pub unit_cost: Option<String>,
    pub confirm_destructive: bool,
    pub performed_by: String,
}

pub(super) async fn assert_not_variable(
    conn: &mut PgConnection,
    t: Uuid,
    product_id: &str,
    variant_id: Option<&str>,
) -> Result<(), ApiError> {
    if variant_id.is_none() {
        let row: Option<(String,)> = sqlx::query_as(
            r#"SELECT type FROM "Product" WHERE tenant_id=$1::uuid AND id=$2 LIMIT 1"#,
        )
        .bind(t)
        .bind(product_id)
        .fetch_optional(&mut *conn)
        .await
        .map_err(repo::db_err)?;
        if row.is_some_and(|r| r.0 == "variable") {
            return Err(ApiError::bad(
                "Variable products use variant-level stock management. \
                 Select a specific variant instead.",
            ));
        }
    }
    Ok(())
}

pub(super) async fn physical_adjust_item(
    conn: &mut PgConnection,
    t: Uuid,
    dto: &PhysicalAdjust,
) -> Result<(), ApiError> {
    super::repo_write::assert_not_destructive_physical(
        conn,
        t,
        &dto.product_id,
        dto.variant_id.as_deref(),
        &dto.warehouse_id,
        dto.quantity.min(0).abs(),
        dto.confirm_destructive,
    )
    .await?;
    operate_physical(
        conn,
        t,
        "add",
        &PhysicalOp {
            product_id: &dto.product_id,
            variant_id: dto.variant_id.as_deref(),
            warehouse_id: &dto.warehouse_id,
            qty: dto.quantity,
            bin_location_id: dto.bin_location_id.as_deref(),
            reference: dto.reason.clone(),
            performed_by: Some(&dto.performed_by),
            ledger_type: Some("PHYSICAL_ADJUSTMENT"),
            unit_cost: dto.unit_cost.clone(),
            consumes_reservation: false,
        },
    )
    .await?;
    if dto.quantity > 0
        && let Some(unit_cost) = &dto.unit_cost
    {
        repo_fifo::create_adjustment_lot(
            conn,
            t,
            &dto.product_id,
            dto.variant_id.as_deref(),
            &dto.warehouse_id,
            dto.quantity,
            unit_cost,
        )
        .await?;
    }
    if dto.quantity < 0 {
        repo_fifo::deduct_adjustment_lots(
            conn,
            t,
            &dto.product_id,
            dto.variant_id.as_deref(),
            &dto.warehouse_id,
            dto.quantity,
        )
        .await?;
    }
    Ok(())
}

pub(super) async fn release_reservation(
    conn: &mut PgConnection,
    t: Uuid,
    id: &str,
    performed_by: &str,
) -> Result<Value, ApiError> {
    let record: Option<(String, String, i64)> = sqlx::query_as(
        r#"SELECT "productId","warehouseId","reservedQuantity"::bigint
           FROM "PhysicalInventory" WHERE tenant_id=$1::uuid AND id=$2 LIMIT 1"#,
    )
    .bind(t)
    .bind(id)
    .fetch_optional(&mut *conn)
    .await
    .map_err(repo::db_err)?;
    if let Some((product_id, warehouse_id, reserved)) = record {
        if reserved <= 0 {
            return Ok(json!({"ok": true, "message": "No active reservation to release"}));
        }
        operate_physical(
            conn,
            t,
            "release",
            &PhysicalOp {
                product_id: &product_id,
                variant_id: None,
                warehouse_id: &warehouse_id,
                qty: reserved,
                bin_location_id: None,
                reference: "manual-release".into(),
                performed_by: Some(performed_by),
                ledger_type: None,
                unit_cost: None,
                consumes_reservation: false,
            },
        )
        .await?;
        return Ok(json!({"ok": true}));
    }
    let item: Option<(String, Option<String>, i64, bool, String)> = sqlx::query_as(
        r#"SELECT oi."productId",oi."variantId",oi.quantity,oi."managedStockReserved",
                  o."displayId"
           FROM "OrderItem" oi
           JOIN "Order" o ON o.id=oi."orderId" AND o.tenant_id=$1::uuid
           WHERE oi.tenant_id=$1::uuid AND oi.id=$2 LIMIT 1"#,
    )
    .bind(t)
    .bind(id)
    .fetch_optional(&mut *conn)
    .await
    .map_err(repo::db_err)?;
    if let Some((product_id, variant_id, quantity, true, display_id)) = item {
        operate_managed(
            conn,
            t,
            "release",
            &ManagedOp {
                product_id: &product_id,
                variant_id: variant_id.as_deref(),
                qty: quantity,
                reference: format!("Manual release: {display_id}"),
                performed_by: Some(performed_by),
                ledger_type: "CANCEL_RELEASE",
            },
        )
        .await?;
        sqlx::query(
            r#"UPDATE "OrderItem" AS oi SET "managedStockReserved"=false
               WHERE oi.tenant_id=$1::uuid AND oi.id=$2"#,
        )
        .bind(t)
        .bind(id)
        .execute(&mut *conn)
        .await
        .map_err(repo::db_err)?;
        return Ok(json!({"ok": true}));
    }
    let comp: Option<(String, Option<String>, i64, bool, String)> = sqlx::query_as(
        r#"SELECT c."productId",c."variantId",c."totalQuantity",c."managedStockReserved",
                  o."displayId"
           FROM "OrderItemComboComponent" c
           JOIN "OrderItem" oi ON oi.id=c."orderItemId" AND oi.tenant_id=$1::uuid
           JOIN "Order" o ON o.id=oi."orderId" AND o.tenant_id=$1::uuid
           WHERE c.tenant_id=$1::uuid AND c.id=$2 LIMIT 1"#,
    )
    .bind(t)
    .bind(id)
    .fetch_optional(&mut *conn)
    .await
    .map_err(repo::db_err)?;
    if let Some((product_id, variant_id, quantity, true, display_id)) = comp {
        operate_managed(
            conn,
            t,
            "release",
            &ManagedOp {
                product_id: &product_id,
                variant_id: variant_id.as_deref(),
                qty: quantity,
                reference: format!("Manual release: {display_id}"),
                performed_by: Some(performed_by),
                ledger_type: "CANCEL_RELEASE",
            },
        )
        .await?;
        sqlx::query(
            r#"UPDATE "OrderItemComboComponent" AS c SET "managedStockReserved"=false
               WHERE c.tenant_id=$1::uuid AND c.id=$2"#,
        )
        .bind(t)
        .bind(id)
        .execute(&mut *conn)
        .await
        .map_err(repo::db_err)?;
        return Ok(json!({"ok": true}));
    }
    Err(ApiError::not_found("Reservation not found"))
}

/// Manual (non-order) reservation. `PhysicalReservation` rows are
/// order-bound (orderId/orderItemId/cycleId, unique per order item +
/// cycle), so a staff hold cannot be one of those rows; it reserves on
/// the `PhysicalInventory` aggregate — exactly what the reservations
/// list shows and what manual release frees. Allocation walks bin rows
/// oldest-updated first (same order as order reservation allocation),
/// never past quantity - reservedQuantity on any row.
pub(super) struct ManualReservation {
    pub product_id: String,
    pub variant_id: Option<String>,
    pub warehouse_id: String,
    pub quantity: i64,
    pub note: Option<String>,
    pub idempotency_key: Option<String>,
    pub performed_by: String,
}

/// Pure allocation plan: (row id, take) pairs, or Err(available).
fn plan_reservation(rows: &[(String, i64, i64)], quantity: i64) -> Result<Vec<(String, i64)>, i64> {
    let available: i64 = rows.iter().map(|(_, q, r)| (q - r).max(0)).sum();
    if quantity > available {
        return Err(available);
    }
    let mut remaining = quantity;
    let mut plan = Vec::new();
    for (id, q, r) in rows {
        if remaining <= 0 {
            break;
        }
        let take = remaining.min((q - r).max(0));
        if take > 0 {
            plan.push((id.clone(), take));
            remaining -= take;
        }
    }
    Ok(plan)
}

pub(super) async fn create_manual_reservation(
    conn: &mut PgConnection,
    t: Uuid,
    dto: &ManualReservation,
) -> Result<Value, ApiError> {
    repo::require_inventory_enabled(conn, t).await?;
    if dto.quantity < 1 {
        return Err(ApiError::bad("quantity must not be less than 1"));
    }
    assert_not_variable(conn, t, &dto.product_id, dto.variant_id.as_deref()).await?;
    let product: Option<(Option<String>,)> = sqlx::query_as(
        r#"SELECT "availabilityMode"::text FROM "Product"
           WHERE tenant_id=$1::uuid AND id=$2 LIMIT 1"#,
    )
    .bind(t)
    .bind(&dto.product_id)
    .fetch_optional(&mut *conn)
    .await
    .map_err(repo::db_err)?;
    match product {
        None => return Err(ApiError::not_found("Product not found")),
        Some((Some(mode),)) if mode == "ALWAYS_IN_STOCK" || mode == "ALWAYS_OUT_OF_STOCK" => {
            return Err(ApiError::bad(
                "Product stock is not physically tracked — cannot reserve",
            ));
        }
        _ => {}
    }
    if let Some(variant_id) = &dto.variant_id {
        let variant: Option<(String,)> = sqlx::query_as(
            r#"SELECT id FROM "ProductVariant"
               WHERE tenant_id=$1::uuid AND id=$2 AND "productId"=$3 LIMIT 1"#,
        )
        .bind(t)
        .bind(variant_id)
        .bind(&dto.product_id)
        .fetch_optional(&mut *conn)
        .await
        .map_err(repo::db_err)?;
        if variant.is_none() {
            return Err(ApiError::not_found("Variant not found for this product"));
        }
    }
    let warehouse: Option<(String,)> =
        sqlx::query_as(r#"SELECT id FROM "Warehouse" WHERE tenant_id=$1::uuid AND id=$2 LIMIT 1"#)
            .bind(t)
            .bind(&dto.warehouse_id)
            .fetch_optional(&mut *conn)
            .await
            .map_err(repo::db_err)?;
    if warehouse.is_none() {
        return Err(ApiError::not_found("Warehouse not found"));
    }
    // Lock every bin row for the target first: concurrent reserves (and
    // the idempotency re-check below) serialise on these rows.
    let rows: Vec<(String, i64, i64)> = sqlx::query_as(
        r#"SELECT id,quantity::bigint,"reservedQuantity"::bigint FROM "PhysicalInventory"
           WHERE tenant_id=$1::uuid AND "productId"=$2
             AND "variantId" IS NOT DISTINCT FROM $3 AND "warehouseId"=$4
           ORDER BY "updatedAt" ASC, id ASC FOR UPDATE"#,
    )
    .bind(t)
    .bind(&dto.product_id)
    .bind(&dto.variant_id)
    .bind(&dto.warehouse_id)
    .fetch_all(&mut *conn)
    .await
    .map_err(repo::db_err)?;
    if rows.is_empty() {
        return Err(ApiError::bad(
            "No physical stock record for this product in the selected warehouse",
        ));
    }
    let reason = match (&dto.idempotency_key, &dto.note) {
        (Some(key), _) => format!("manual-reservation:{key}"),
        (None, Some(note)) if !note.trim().is_empty() => note.trim().to_string(),
        _ => "manual-reservation".to_string(),
    };
    if dto.idempotency_key.is_some() {
        let dup: Option<(String,)> = sqlx::query_as(
            r#"SELECT id FROM "PhysicalInventoryLedger"
               WHERE tenant_id=$1::uuid AND "productId"=$2
                 AND "variantId" IS NOT DISTINCT FROM $3
                 AND "warehouseId"=$4 AND type='RESERVE' AND reason=$5
               LIMIT 1"#,
        )
        .bind(t)
        .bind(&dto.product_id)
        .bind(&dto.variant_id)
        .bind(&dto.warehouse_id)
        .bind(&reason)
        .fetch_optional(&mut *conn)
        .await
        .map_err(repo::db_err)?;
        if dup.is_some() {
            let reserved: i64 = rows.iter().map(|(_, _, r)| *r).sum();
            let on_hand: i64 = rows.iter().map(|(_, q, _)| *q).sum();
            return Ok(json!({"ok": true, "duplicate": true,
                "productId": dto.product_id, "variantId": dto.variant_id,
                "warehouseId": dto.warehouse_id, "quantity": dto.quantity,
                "reservedQuantity": reserved,
                "availableQuantity": (on_hand - reserved).max(0)}));
        }
    }
    let plan = plan_reservation(&rows, dto.quantity).map_err(|available| {
        ApiError::conflict(format!(
            "Only {available} available to reserve in this warehouse (requested {})",
            dto.quantity
        ))
    })?;
    let by_id: std::collections::HashMap<&str, (i64, i64)> = rows
        .iter()
        .map(|(id, q, r)| (id.as_str(), (*q, *r)))
        .collect();
    for (row_id, take) in &plan {
        let claimed: Option<(String,)> = sqlx::query_as(
            r#"UPDATE "PhysicalInventory" AS pi
               SET "reservedQuantity"=pi."reservedQuantity"+$3,
                   "updatedAt"=clock_timestamp()
               WHERE pi.tenant_id=$1::uuid AND pi.id=$2
                 AND pi.quantity-pi."reservedQuantity">=$3
               RETURNING pi.id"#,
        )
        .bind(t)
        .bind(row_id)
        .bind(take)
        .fetch_optional(&mut *conn)
        .await
        .map_err(repo::db_err)?;
        if claimed.is_none() {
            return Err(ApiError::conflict("Stock changed while reserving — retry"));
        }
        let (on_hand, reserved_before) = by_id[row_id.as_str()];
        sqlx::query(
            r#"INSERT INTO "PhysicalInventoryLedger"
               (tenant_id,id,"productId","variantId","warehouseId",quantity,direction,
                "stockBefore","stockAfter","reservedBefore","reservedAfter",type,reason,
                "performedBy")
               VALUES ($1::uuid,$2,$3,$4,$5,$6,'OUT'::"MovementDirection",$7,$7,$8,$9,
                       'RESERVE',$10,$11)"#,
        )
        .bind(t)
        .bind(Uuid::new_v4().to_string())
        .bind(&dto.product_id)
        .bind(&dto.variant_id)
        .bind(&dto.warehouse_id)
        .bind(take)
        .bind(on_hand)
        .bind(reserved_before)
        .bind(reserved_before + take)
        .bind(&reason)
        .bind(&dto.performed_by)
        .execute(&mut *conn)
        .await
        .map_err(repo::db_err)?;
    }
    let reserved: i64 = rows.iter().map(|(_, _, r)| *r).sum::<i64>() + dto.quantity;
    let on_hand: i64 = rows.iter().map(|(_, q, _)| *q).sum();
    Ok(json!({"ok": true, "duplicate": false,
        "productId": dto.product_id, "variantId": dto.variant_id,
        "warehouseId": dto.warehouse_id, "quantity": dto.quantity,
        "reservedQuantity": reserved,
        "availableQuantity": (on_hand - reserved).max(0)}))
}

#[cfg(test)]
#[allow(clippy::unwrap_used)]
mod tests {
    use super::plan_reservation;

    fn rows() -> Vec<(String, i64, i64)> {
        vec![("a".into(), 10, 4), ("b".into(), 5, 5), ("c".into(), 3, 0)]
    }

    #[test]
    fn plan_allocates_oldest_first_skipping_full_rows() {
        assert_eq!(
            plan_reservation(&rows(), 7).unwrap(),
            vec![("a".to_string(), 6), ("c".to_string(), 1)]
        );
        assert_eq!(plan_reservation(&rows(), 9).unwrap().len(), 2);
    }

    #[test]
    fn plan_rejects_beyond_available_with_count() {
        assert_eq!(plan_reservation(&rows(), 10), Err(9));
        assert_eq!(plan_reservation(&[], 1), Err(0));
    }
}
