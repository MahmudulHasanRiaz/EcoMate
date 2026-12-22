//! Order-create response subset (full Node include shape
//! remaining — see ORDERS-COVERAGE.md).

use ecomate_core::error::HttpError;
use serde_json::{Value, json};
use sqlx::{PgConnection, Row};

use super::create::Prepared;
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
         o.\"paymentStatus\"::text AS ps, o.\"customerId\", o.\"guestName\", o.\"guestPhone\" \
         FROM \"Order\" o WHERE o.tenant_id = $1::uuid AND o.id = $2 LIMIT 1",
    )
    .bind(tid)
    .bind(order_id)
    .fetch_one(&mut *conn)
    .await
    .map_err(|_| HttpError::internal())?;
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
        "id": row.get::<String, _>("id"),
        "displayId": row.get::<String, _>("displayId"),
        "statusId": prep.status_id,
        "subtotal": row.get::<String, _>("subtotal"),
        "shippingCharge": row.get::<String, _>("shipping"),
        "discount": row.get::<String, _>("discount"),
        "discountType": row.get::<String, _>("discountType"),
        "autoDiscount": row.get::<String, _>("auto"),
        "total": row.get::<String, _>("total"),
        "paymentStatus": row.get::<String, _>("ps"),
        "customerId": row.try_get::<Option<String>, _>("customerId").ok().flatten(),
        "guestName": row.try_get::<Option<String>, _>("guestName").ok().flatten(),
        "guestPhone": row.try_get::<Option<String>, _>("guestPhone").ok().flatten(),
        "items": items_json,
    });
    if !prep.warnings.is_empty() {
        out["warnings"] = json!(prep.warnings);
    }
    Ok(out)
}
