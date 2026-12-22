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
        r#"SELECT "productId","warehouseId","reservedQuantity"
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
