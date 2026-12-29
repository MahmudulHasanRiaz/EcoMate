//! Order-create leg 23 managed-stock reserve: product then variant
//! rows FOR UPDATE in sorted order (Node lock order), reservedStock
//! increment, InventoryLog 'reserve', ManagedStockLedger RESERVE.

use ecomate_core::error::HttpError;
use sqlx::{PgConnection, Row};
use uuid::Uuid;

use super::create_repo as repo;

pub(super) async fn reserve_managed(
    conn: &mut PgConnection,
    tid: &str,
    product_id: &str,
    variant_id: Option<&str>,
    qty: i64,
    display: &str,
    order_id: &str,
) -> Result<(), HttpError> {
    let prow = sqlx::query(
        "SELECT p.stock::bigint AS stock, p.\"reservedStock\"::bigint AS \"reservedStock\" FROM \"Product\" p \
         WHERE p.tenant_id = $1::uuid AND p.id = $2 FOR UPDATE",
    )
    .bind(tid)
    .bind(product_id)
    .fetch_optional(&mut *conn)
    .await
    .map_err(|_| HttpError::internal())?;
    let Some(prow) = prow else { return Ok(()) };
    let (stock, reserved) = if let Some(vid) = variant_id {
        let vrow = sqlx::query(
            "SELECT v.stock::bigint AS stock, v.\"reservedStock\"::bigint AS \"reservedStock\" FROM \"ProductVariant\" v \
             WHERE v.tenant_id = $1::uuid AND v.id = $2 FOR UPDATE",
        )
        .bind(tid)
        .bind(vid)
        .fetch_optional(&mut *conn)
        .await
        .map_err(|_| HttpError::internal())?;
        let row = vrow.as_ref().unwrap_or(&prow);
        (
            row.try_get::<i64, _>("stock")
                .map_err(|_| HttpError::internal())?,
            row.try_get::<i64, _>("reservedStock")
                .map_err(|_| HttpError::internal())?,
        )
    } else {
        (
            prow.try_get::<i64, _>("stock")
                .map_err(|_| HttpError::internal())?,
            prow.try_get::<i64, _>("reservedStock")
                .map_err(|_| HttpError::internal())?,
        )
    };
    if let Some(vid) = variant_id {
        sqlx::query(
            "UPDATE \"ProductVariant\" v SET \"reservedStock\" = v.\"reservedStock\" + $3, \
             \"updatedAt\" = clock_timestamp() WHERE v.tenant_id = $1::uuid AND v.id = $2",
        )
        .bind(tid)
        .bind(vid)
        .bind(qty)
        .execute(&mut *conn)
        .await
        .map_err(|_| HttpError::internal())?;
    } else {
        sqlx::query(
            "UPDATE \"Product\" p SET \"reservedStock\" = p.\"reservedStock\" + $3, \
             \"updatedAt\" = clock_timestamp() WHERE p.tenant_id = $1::uuid AND p.id = $2",
        )
        .bind(tid)
        .bind(product_id)
        .bind(qty)
        .execute(&mut *conn)
        .await
        .map_err(|_| HttpError::internal())?;
    }
    sqlx::query(
        "INSERT INTO \"InventoryLog\" (tenant_id, id, \"productId\", \"variantId\", quantity, type, reason, \"performedBy\") \
         VALUES ($1::uuid,$2,$3,$4,$5,'reserve',$6,'system')",
    )
    .bind(tid)
    .bind(Uuid::new_v4().to_string())
    .bind(product_id)
    .bind(variant_id)
    .bind(qty)
    .bind(format!("Reserved for Order create: {display}"))
    .execute(&mut *conn)
    .await
    .map_err(repo::map_pg)?;
    sqlx::query(
        "INSERT INTO \"ManagedStockLedger\" (tenant_id, id, \"productId\", \"variantId\", \"comboId\", \
         quantity, direction, type, \"stockBefore\", \"stockAfter\", \"reservedBefore\", \
         \"reservedAfter\", \"referenceType\", \"referenceId\", \"performedById\", note) \
         VALUES ($1::uuid,$2,$3,$4,NULL,$5,'OUT'::\"MovementDirection\",'RESERVE'::\"ManagedStockMovementType\", \
         $6,$6,$7,$8,'ORDER'::\"ReferenceEntity\",$9,'system',$10)",
    )
    .bind(tid)
    .bind(Uuid::new_v4().to_string())
    .bind(product_id)
    .bind(variant_id)
    .bind(qty)
    .bind(stock)
    .bind(reserved)
    .bind(reserved + qty)
    .bind(order_id)
    .bind(format!("Reserved for Order create: {display}"))
    .execute(&mut *conn)
    .await
    .map_err(repo::map_pg)?;
    Ok(())
}
