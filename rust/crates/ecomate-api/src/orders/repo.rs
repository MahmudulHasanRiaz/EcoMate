//! SQL only. Every query carries tenant_id predicate (RLS second line);
//! Decimal columns read ::text exact, mirroring Node Drizzle repos.

use ecomate_core::error::HttpError;
use serde_json::{Value, json};
use sqlx::{PgConnection, Row};

/// Real "Order" columns (Node gate-a DDL): displayId (no
/// orderNumber), statusId (no status), paymentOptionType enum
/// (no paymentMethod). Selecting a nonexistent column 500s both
/// list and detail. Enum columns cast ::text like orders_extra.
const ORDER_COLUMNS: &str = "o.id, o.\"displayId\", o.\"statusId\", o.subtotal::text AS subtotal, \
    o.discount::text AS discount, o.\"autoDiscount\"::text AS \"autoDiscount\", \
    o.\"shippingCost\"::text AS \"shippingCost\", o.total::text AS total, \
    o.\"paymentOptionType\"::text AS \"paymentOptionType\", \
    o.\"paymentStatus\"::text AS \"paymentStatus\", o.\"guestName\", o.\"guestPhone\"";

fn order_json(row: &sqlx::postgres::PgRow) -> Value {
    json!({
        "id": row.try_get::<String, _>("id").unwrap_or_default(),
        "displayId": row.try_get::<Option<String>, _>("displayId").ok().flatten(),
        "statusId": row.try_get::<Option<String>, _>("statusId").ok().flatten(),
        "subtotal": row.try_get::<Option<String>, _>("subtotal").ok().flatten(),
        "discount": row.try_get::<Option<String>, _>("discount").ok().flatten(),
        "autoDiscount": row.try_get::<Option<String>, _>("autoDiscount").ok().flatten(),
        "shippingCost": row.try_get::<Option<String>, _>("shippingCost").ok().flatten(),
        "total": row.try_get::<Option<String>, _>("total").ok().flatten(),
        "paymentOptionType": row.try_get::<Option<String>, _>("paymentOptionType").ok().flatten(),
        "paymentStatus": row.try_get::<Option<String>, _>("paymentStatus").ok().flatten(),
        "guestName": row.try_get::<Option<String>, _>("guestName").ok().flatten(),
        "guestPhone": row.try_get::<Option<String>, _>("guestPhone").ok().flatten(),
    })
}

/// Staff order list page, newest first.
pub async fn list_orders(
    conn: &mut PgConnection,
    tenant_id: &str,
    limit: i64,
    offset: i64,
) -> Result<Vec<Value>, HttpError> {
    let rows = sqlx::query(sqlx::AssertSqlSafe(format!(
        "SELECT {ORDER_COLUMNS} FROM \"Order\" o WHERE o.tenant_id = $1::uuid \
         ORDER BY o.\"createdAt\" DESC LIMIT $2 OFFSET $3"
    )))
    .bind(tenant_id)
    .bind(limit)
    .bind(offset)
    .fetch_all(conn)
    .await
    .map_err(|_| HttpError::internal())?;
    Ok(rows.iter().map(order_json).collect())
}

/// One order by id within tenant.
pub async fn get_order(
    conn: &mut PgConnection,
    tenant_id: &str,
    id: &str,
) -> Result<Value, HttpError> {
    let row = sqlx::query(sqlx::AssertSqlSafe(format!(
        "SELECT {ORDER_COLUMNS} FROM \"Order\" o \
         WHERE o.tenant_id = $1::uuid AND o.id = $2 LIMIT 1"
    )))
    .bind(tenant_id)
    .bind(id)
    .fetch_optional(conn)
    .await
    .map_err(|_| HttpError::internal())?;
    row.map(|r| order_json(&r))
        .ok_or_else(|| HttpError::not_found("Order not found"))
}

/// Coupon row by code within tenant (validate path, no lock).
pub async fn find_coupon(
    conn: &mut PgConnection,
    tenant_id: &str,
    code: &str,
) -> Result<Option<sqlx::postgres::PgRow>, HttpError> {
    sqlx::query(
        "SELECT c.id, c.code, c.type, c.value::text AS value, \
                c.\"minOrderValue\"::text AS \"minOrderValue\", \
                c.\"percentageCap\"::text AS \"percentageCap\", \
                c.\"isActive\", c.\"maxUses\", c.\"usedCount\", \
                c.\"maxUsesPerCustomer\", \
                (c.\"expiresAt\" IS NOT NULL AND now() > c.\"expiresAt\") AS expired, \
                (c.\"startsAt\" IS NOT NULL AND now() < c.\"startsAt\") AS not_started \
         FROM \"Coupon\" c WHERE c.tenant_id = $1::uuid AND c.code = $2 LIMIT 1",
    )
    .bind(tenant_id)
    .bind(code)
    .fetch_optional(conn)
    .await
    .map_err(|_| HttpError::internal())
}

/// Per-customer coupon usage count.
pub async fn coupon_usage_count(
    conn: &mut PgConnection,
    tenant_id: &str,
    coupon_id: &str,
    customer_key: &str,
) -> Result<i64, HttpError> {
    sqlx::query_scalar::<_, i64>(
        "SELECT count(*) FROM \"CouponUsage\" \
         WHERE tenant_id = $1::uuid AND \"couponId\" = $2 AND \"userId\" = $3",
    )
    .bind(tenant_id)
    .bind(coupon_id)
    .bind(customer_key)
    .fetch_one(conn)
    .await
    .map_err(|_| HttpError::internal())
}

/// Staff customer list page, newest first.
pub async fn list_customers(
    conn: &mut PgConnection,
    tenant_id: &str,
    limit: i64,
    offset: i64,
) -> Result<Vec<Value>, HttpError> {
    let rows = sqlx::query(
        "SELECT cp.id, cp.name, cp.email, cp.phone \
         FROM \"CustomerProfile\" cp WHERE cp.tenant_id = $1::uuid \
         ORDER BY cp.\"createdAt\" DESC LIMIT $2 OFFSET $3",
    )
    .bind(tenant_id)
    .bind(limit)
    .bind(offset)
    .fetch_all(conn)
    .await
    .map_err(|_| HttpError::internal())?;
    Ok(rows
        .iter()
        .map(|r| {
            json!({
                "id": r.try_get::<String, _>("id").unwrap_or_default(),
                "name": r.try_get::<Option<String>, _>("name").ok().flatten(),
                "email": r.try_get::<Option<String>, _>("email").ok().flatten(),
                "phone": r.try_get::<Option<String>, _>("phone").ok().flatten(),
            })
        })
        .collect())
}

#[cfg(test)]
mod tests {
    use super::ORDER_COLUMNS;

    #[test]
    fn order_columns_are_real_order_columns() {
        for col in [
            r#"o."displayId""#,
            r#"o."statusId""#,
            r#"o."paymentOptionType"::text"#,
            r#"o."paymentStatus"::text"#,
            r#"o."shippingCost"::text"#,
        ] {
            assert!(
                ORDER_COLUMNS.contains(col),
                "missing {col}: {ORDER_COLUMNS}"
            );
        }
        for gone in [r#""orderNumber""#, "o.status,", r#""paymentMethod""#] {
            assert!(
                !ORDER_COLUMNS.contains(gone),
                "nonexistent {gone}: {ORDER_COLUMNS}"
            );
        }
    }
}
