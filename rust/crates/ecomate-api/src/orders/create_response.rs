//! Order-create response subset (full Node include shape
//! remaining — see ORDERS-COVERAGE.md).

use ecomate_core::error::HttpError;
use serde_json::{Value, json};
use sqlx::{PgConnection, Row};

use super::create::Prepared;
use super::create_repo as repo;
use super::create_tx::Line;
use super::create_write::persist;

pub(super) async fn build_response(
    conn: &mut PgConnection,
    tid: &str,
    prep: &Prepared,
    lines: &[Line],
    item_ids: &[String],
    order_id: &str,
) -> Result<Value, HttpError> {
    let dto = &prep.dto;
    // Response: created order subset + items + warnings (full
    // Node include shape remaining, documented).
    let row = sqlx::query(
        "SELECT o.id, o.\"displayId\", o.subtotal::text AS subtotal, \
         o.\"shippingCharge\"::text AS shipping, o.discount::text AS discount, \
         o.\"discountType\", o.\"autoDiscount\"::text AS auto, o.total::text AS total, \
         o.\"paymentStatus\"::text AS ps, o.\"customerId\", o.\"guestName\", o.\"guestPhone\", \
         o.\"viewToken\" \
         FROM \"Order\" o WHERE o.tenant_id = $1::uuid AND o.id = $2 LIMIT 1",
    )
    .bind(tid)
    .bind(order_id)
    .fetch_one(&mut *conn)
    .await
    .map_err(repo::internal)?;
    let items_json: Vec<Value> = dto
        .items
        .iter()
        .zip(lines)
        .zip(item_ids.iter())
        .map(|((item, line), id)| {
            json!({
                "id": id,
                "productId": line.product_id,
                "variantId": line.variant_id,
                "comboId": line.combo_id,
                "quantity": item.quantity,
                "price": persist(line.price),
            })
        })
        .collect();
    let mut out = json!({
        "id": row.try_get::<String, _>("id").map_err(repo::internal)?,
        "displayId": row.try_get::<String, _>("displayId").map_err(repo::internal)?,
        "statusId": prep.status_id,
        "subtotal": row.try_get::<String, _>("subtotal").map_err(repo::internal)?,
        "shippingCharge": row.try_get::<String, _>("shipping").map_err(repo::internal)?,
        "discount": row.try_get::<String, _>("discount").map_err(repo::internal)?,
        "discountType": row.try_get::<String, _>("discountType").map_err(repo::internal)?,
        "autoDiscount": row.try_get::<String, _>("auto").map_err(repo::internal)?,
        "total": row.try_get::<String, _>("total").map_err(repo::internal)?,
        "paymentStatus": row.try_get::<String, _>("ps").map_err(repo::internal)?,
        "customerId": row.try_get::<Option<String>, _>("customerId").ok().flatten(),
        "guestName": row.try_get::<Option<String>, _>("guestName").ok().flatten(),
        "guestPhone": row.try_get::<Option<String>, _>("guestPhone").ok().flatten(),
        "viewToken": row.try_get::<Option<String>, _>("viewToken").ok().flatten(),
        "items": items_json,
    });
    if !prep.warnings.is_empty() {
        out["warnings"] = json!(prep.warnings);
    }
    Ok(out)
}
