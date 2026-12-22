//! Global-search SQL (Node search-drizzle.repository.ts verbatim
//! predicates/order): tenant_id=$1::uuid on every table/join/
//! subquery, ILIKE ESCAPE '\', money ::text, id tiebreakers.
use super::dto::{ApiError, escape_like, js_number};
use ecomate_core::error::HttpError;
use serde_json::{Value, json};
use sqlx::PgConnection;
use uuid::Uuid;

pub(super) fn db_err(e: sqlx::Error) -> ApiError {
    tracing::error!(error = %e, "search query failed");
    ApiError(HttpError::internal())
}

type OrderRow = (
    String,
    String,
    String,
    Option<String>,
    Option<String>,
    Option<String>,
);

pub(super) async fn orders(
    conn: &mut PgConnection,
    t: Uuid,
    sanitized: &str,
    limit: i64,
) -> Result<Vec<Value>, ApiError> {
    let pattern = format!("%{}%", escape_like(sanitized));
    let prefix = format!("{}%", escape_like(sanitized));
    let rows: Vec<OrderRow> = sqlx::query_as(
        r#"SELECT o.id, o."displayId", o.total::text,
                      os.name AS status,
                      COALESCE(cp.name, o."guestName") AS "customerName",
                      COALESCE(cp.phone, o."guestPhone") AS phone
               FROM "Order" o
               LEFT JOIN "OrderStatus" os ON os.id = o."statusId"
                 AND os.tenant_id = $1::uuid
               LEFT JOIN "CustomerProfile" cp ON cp.id = o."customerId"
                 AND cp.tenant_id = $1::uuid
               WHERE o.tenant_id = $1::uuid AND (o."displayId" ILIKE $2 ESCAPE '\'
                 OR o."guestName" ILIKE $2 ESCAPE '\'
                 OR o."guestPhone" ILIKE $2 ESCAPE '\'
                 OR cp.phone ILIKE $2 ESCAPE '\'
                 OR cp.name ILIKE $2 ESCAPE '\')
               ORDER BY (o."displayId" ILIKE $4 ESCAPE '\'
                 OR o."guestPhone" ILIKE $4 ESCAPE '\'
                 OR cp.phone ILIKE $4 ESCAPE '\') DESC,
                 o."createdAt" DESC, o.id ASC LIMIT $3::int"#,
    )
    .bind(t)
    .bind(&pattern)
    .bind(limit)
    .bind(&prefix)
    .fetch_all(&mut *conn)
    .await
    .map_err(db_err)?;
    Ok(rows
        .into_iter()
        .map(|(id, display_id, total, status, customer_name, phone)| {
            json!({
                "id": id,
                "displayId": display_id,
                "total": js_number(&total),
                "status": status,
                "customerName": customer_name,
                "phone": phone,
            })
        })
        .collect())
}

pub(super) async fn products(
    conn: &mut PgConnection,
    t: Uuid,
    sanitized: &str,
    limit: i64,
) -> Result<Vec<Value>, ApiError> {
    let pattern = format!("%{}%", escape_like(sanitized));
    let prefix = format!("{}%", escape_like(sanitized));
    let rows: Vec<(String, String, Option<String>, Option<String>)> = sqlx::query_as(
        r#"SELECT p.id, p.name, p.sku,
                  CASE WHEN p.type = 'variable' THEN COALESCE(
                    (SELECT MIN(COALESCE(pv."salePrice", pv.price))
                     FROM "ProductVariant" pv WHERE pv.tenant_id = $1::uuid
                     AND pv."productId" = p.id
                     AND COALESCE(pv."salePrice", pv.price) IS NOT NULL),
                    p."basePrice")
                  ELSE COALESCE(p."salePrice", p."basePrice") END::text AS price
           FROM "Product" p WHERE p.tenant_id = $1::uuid
             AND p."isActive" = true AND (p.name ILIKE $2 ESCAPE '\'
             OR p.sku ILIKE $2 ESCAPE '\'
             OR EXISTS (SELECT 1 FROM "ProductVariant" pv
                        WHERE pv.tenant_id = $1::uuid AND pv."productId" = p.id
                        AND pv.sku ILIKE $2 ESCAPE '\'))
           ORDER BY (p.sku ILIKE $4 ESCAPE '\'
             OR p.name ILIKE $4 ESCAPE '\') DESC, p.name ASC, p.id ASC
           LIMIT $3::int"#,
    )
    .bind(t)
    .bind(&pattern)
    .bind(limit)
    .bind(&prefix)
    .fetch_all(&mut *conn)
    .await
    .map_err(db_err)?;
    Ok(rows
        .into_iter()
        .map(|(id, name, sku, price)| {
            json!({
                "id": id,
                "name": name,
                "sku": sku,
                // Node Number(null price) is 0; price text is
                // non-null whenever basePrice is set.
                "price": price.as_deref().map(js_number).unwrap_or_else(|| Value::from(0)),
            })
        })
        .collect())
}

pub(super) async fn customers(
    conn: &mut PgConnection,
    t: Uuid,
    sanitized: &str,
    limit: i64,
) -> Result<Vec<Value>, ApiError> {
    let pattern = format!("%{}%", escape_like(sanitized));
    let prefix = format!("{}%", escape_like(sanitized));
    let rows: Vec<(String, String, String, String)> = sqlx::query_as(
        r#"SELECT id, name, phone, COALESCE(email, '') AS email
           FROM "CustomerProfile" WHERE tenant_id = $1::uuid
             AND (name ILIKE $2 ESCAPE '\' OR email ILIKE $2 ESCAPE '\'
             OR phone ILIKE $2 ESCAPE '\')
           ORDER BY (phone ILIKE $4 ESCAPE '\'
             OR name ILIKE $4 ESCAPE '\') DESC, name ASC, id ASC
           LIMIT $3::int"#,
    )
    .bind(t)
    .bind(&pattern)
    .bind(limit)
    .bind(&prefix)
    .fetch_all(&mut *conn)
    .await
    .map_err(db_err)?;
    Ok(rows
        .into_iter()
        .map(|(id, name, phone, email)| {
            json!({"id": id, "name": name, "phone": phone, "email": email})
        })
        .collect())
}
