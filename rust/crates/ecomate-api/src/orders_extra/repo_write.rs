//! Wave24 orders_extra write legs. Tenant predicates use
//! `tenant_id = $n::uuid` exactly; money is Decimal/text only.

use ecomate_core::error::HttpError;
use rust_decimal::Decimal;
use serde_json::{Value, json};
use sqlx::PgConnection;
use std::collections::HashMap;
use std::str::FromStr;

use super::logic;
use super::repo::{self, RepoResult};

const NOW: &str = "(now() AT TIME ZONE 'UTC')";
const TS: &str = "'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"'";

#[derive(Debug)]
pub enum WriteErr {
    Http(HttpError),
    Body(u16, Value),
}
impl From<ecomate_db::DbError> for WriteErr {
    fn from(_: ecomate_db::DbError) -> Self {
        Self::Http(HttpError::internal())
    }
}
impl From<HttpError> for WriteErr {
    fn from(e: HttpError) -> Self {
        Self::Http(e)
    }
}
pub type WResult<T> = Result<T, WriteErr>;

pub struct OrderRow {
    pub status: Option<String>,
    pub trashed: bool,
    pub kind: Option<String>,
    pub assigned: Option<String>,
    pub timeline: Value,
    pub shipping_charge: String,
    pub discount: String,
    pub discount_type: Option<String>,
    pub shipping_cost: Option<String>,
}

pub async fn order_row(
    conn: &mut PgConnection,
    tid: &str,
    id: &str,
) -> RepoResult<Option<OrderRow>> {
    #[allow(clippy::type_complexity)]
    let row: Option<(
        Option<String>,
        bool,
        Option<String>,
        Option<String>,
        Option<Value>,
        String,
        String,
        Option<String>,
        Option<String>,
    )> = sqlx::query_as(
        r#"SELECT s.name, o."trashedAt" IS NOT NULL, o.kind::text,
                  o."assignedToId", o.timeline,
                  o."shippingCharge"::text, o.discount::text,
                  o."discountType", o."shippingCost"::text
           FROM "Order" o
           LEFT JOIN "OrderStatus" s
             ON s.tenant_id = o.tenant_id AND s.id = o."statusId"
           WHERE o.tenant_id = $1::uuid AND o.id = $2 LIMIT 1"#,
    )
    .bind(tid)
    .bind(id)
    .fetch_optional(conn)
    .await
    .map_err(repo::db_err)?;
    Ok(row.map(|r| OrderRow {
        status: r.0,
        trashed: r.1,
        kind: r.2,
        assigned: r.3,
        timeline: r.4.unwrap_or_else(|| json!([])),
        shipping_charge: r.5,
        discount: r.6,
        discount_type: r.7,
        shipping_cost: r.8,
    }))
}

pub fn items_locked(status: &str) -> WriteErr {
    WriteErr::Body(
        409,
        json!({
            "statusCode": 409, "code": "ORDER_ITEMS_LOCKED",
            "statusName": status,
            "message": format!(
                "Items of a \"{status}\" order can no longer be changed — the goods have already left the warehouse. Use the order status or return workflow instead."
            ),
        }),
    )
}

pub fn assert_items_editable(status: Option<&str>) -> WResult<()> {
    if let Some(s) = status
        && logic::ITEM_BLOCKED.contains(&s)
    {
        return Err(items_locked(s));
    }
    Ok(())
}

/// Exact totals from stored lines (Node exactTotalsTx).
async fn exact_totals(
    conn: &mut PgConnection,
    tid: &str,
    order_id: &str,
    shipping: &str,
    discount: &str,
    discount_type: &str,
) -> RepoResult<(String, String)> {
    let rows: Vec<(String, i64, Option<String>)> = sqlx::query_as(
        r#"SELECT i.price::text, i.quantity, i."addonAmount"::text
           FROM "OrderItem" i
           WHERE i.tenant_id = $1::uuid AND i."orderId" = $2"#,
    )
    .bind(tid)
    .bind(order_id)
    .fetch_all(conn)
    .await
    .map_err(repo::db_err)?;
    let mut subtotal = Decimal::ZERO;
    for (price, qty, addon) in rows {
        let p = Decimal::from_str(&price).unwrap_or_default();
        let a = addon
            .as_deref()
            .and_then(|s| Decimal::from_str(s).ok())
            .unwrap_or_default();
        subtotal += p * Decimal::from(qty) + a;
    }
    let ship = Decimal::from_str(shipping).unwrap_or_default();
    let disc = Decimal::from_str(discount).unwrap_or_default();
    let effective = if discount_type == "percentage" {
        subtotal * disc / Decimal::from(100)
    } else {
        disc
    };
    let mut total = subtotal + ship - effective;
    if total < Decimal::ZERO {
        total = Decimal::ZERO;
    }
    Ok((logic::money2(subtotal), logic::money2(total)))
}

/// Recompute totals + timeline + optional auto-assign, return order.
pub async fn rewrite_order(
    conn: &mut PgConnection,
    tid: &str,
    order_id: &str,
    timeline: &Value,
    assign: Option<&str>,
) -> WResult<Value> {
    let row = order_row(conn, tid, order_id)
        .await?
        .ok_or_else(|| HttpError::coded_db("P2025", " Record to update not found (Order)"))?;
    let (subtotal, total) = exact_totals(
        conn,
        tid,
        order_id,
        &row.shipping_charge,
        &row.discount,
        row.discount_type.as_deref().unwrap_or("flat"),
    )
    .await?;
    let updated: Option<String> = sqlx::query_scalar(sqlx::AssertSqlSafe(format!(
        r#"UPDATE "Order" SET subtotal = $3::numeric, total = $4::numeric,
             timeline = $5::jsonb, "updatedAt" = {NOW},
             "assignedToId" = COALESCE($6, "assignedToId"),
             "assignedAt" = CASE WHEN $6 IS NULL THEN "assignedAt"
               ELSE {NOW} END
           WHERE tenant_id = $1::uuid AND id = $2 RETURNING id"#
    )))
    .bind(tid)
    .bind(order_id)
    .bind(&subtotal)
    .bind(&total)
    .bind(timeline.to_string())
    .bind(assign)
    .fetch_optional(&mut *conn)
    .await
    .map_err(repo::db_err)?;
    if updated.is_none() {
        return Err(HttpError::coded_db("P2025", " Record to update not found (Order)").into());
    }
    repo::order_by_id(conn, tid, order_id)
        .await?
        .ok_or_else(|| WriteErr::Http(HttpError::internal()))
}

pub struct ItemRow {
    pub id: String,
    pub product_id: Option<String>,
    pub variant_id: Option<String>,
    pub quantity: i64,
    pub price: String,
    pub is_manual: bool,
    pub manual_name: Option<String>,
    pub deducted: bool,
    pub customization: Option<Value>,
    pub product_name: Option<String>,
}

pub async fn order_items(
    conn: &mut PgConnection,
    tid: &str,
    order_id: &str,
) -> RepoResult<Vec<ItemRow>> {
    #[allow(clippy::type_complexity)]
    let rows: Vec<(
        String,
        Option<String>,
        Option<String>,
        i64,
        String,
        bool,
        Option<String>,
        bool,
        Option<Value>,
        Option<String>,
    )> = sqlx::query_as(
        r#"SELECT i.id, i."productId", i."variantId", i.quantity,
                  i.price::text, i."isManual", i."manualName",
                  COALESCE(i."managedStockDeducted", false),
                  i.customization, p.name
           FROM "OrderItem" i
           LEFT JOIN "Product" p
             ON p.tenant_id = i.tenant_id AND p.id = i."productId"
           WHERE i.tenant_id = $1::uuid AND i."orderId" = $2
           ORDER BY i."createdAt" ASC, i.id ASC"#,
    )
    .bind(tid)
    .bind(order_id)
    .fetch_all(conn)
    .await
    .map_err(repo::db_err)?;
    Ok(rows
        .into_iter()
        .map(|r| ItemRow {
            id: r.0,
            product_id: r.1,
            variant_id: r.2,
            quantity: r.3,
            price: r.4,
            is_manual: r.5,
            manual_name: r.6,
            deducted: r.7,
            customization: r.8,
            product_name: r.9,
        })
        .collect())
}

pub fn ordered_map(items: &[ItemRow]) -> HashMap<String, i64> {
    let mut m: HashMap<String, i64> = HashMap::new();
    for i in items {
        if let Some(pid) = &i.product_id {
            let key = format!("{}::{}", pid, i.variant_id.clone().unwrap_or_default());
            *m.entry(key).or_insert(0) += i.quantity;
        }
    }
    m
}

/// Product availability guard for add-item (Node addItem pre-seam).
pub async fn product_guard(
    conn: &mut PgConnection,
    tid: &str,
    product_id: &str,
    variant_id: Option<&str>,
    qty: i64,
) -> WResult<()> {
    let row: Option<(String, Option<String>, i64, i64)> = sqlx::query_as(
        r#"SELECT p.name, p."availabilityMode"::text,
                  COALESCE(p.stock, 0), COALESCE(p."reservedStock", 0)
           FROM "Product" p
           WHERE p.tenant_id = $1::uuid AND p.id = $2 LIMIT 1"#,
    )
    .bind(tid)
    .bind(product_id)
    .fetch_optional(&mut *conn)
    .await
    .map_err(repo::db_err)?;
    let (name, mode, mut stock, mut reserved) = match row {
        Some(r) => r,
        None => return Ok(()), // Node FK/stock seam surfaces it; no fake 404
    };
    if let Some(vid) = variant_id {
        let v: Option<(i64, i64)> = sqlx::query_as(
            r#"SELECT COALESCE(v.stock, 0), COALESCE(v."reservedStock", 0)
               FROM "ProductVariant" v
               WHERE v.tenant_id = $1::uuid AND v.id = $2 LIMIT 1"#,
        )
        .bind(tid)
        .bind(vid)
        .fetch_optional(conn)
        .await
        .map_err(repo::db_err)?;
        if let Some((s, r)) = v {
            stock = s;
            reserved = r;
        }
    }
    if mode.as_deref() == Some("ALWAYS_OUT_OF_STOCK") {
        return Err(HttpError::bad_request(format!(
            "Product \"{name}\" is out of stock and cannot be ordered"
        ))
        .into());
    }
    if mode.as_deref() == Some("MANAGED_STOCK") {
        let available = stock - reserved;
        if available <= 0 {
            return Err(HttpError::bad_request(format!(
                "Product \"{name}\" is out of stock and cannot be ordered"
            ))
            .into());
        }
        if qty > available {
            return Err(HttpError::bad_request(format!(
                "Only {available} unit(s) of \"{name}\" are in stock (requested {qty})"
            ))
            .into());
        }
    }
    Ok(())
}

#[allow(clippy::too_many_arguments)]
pub async fn insert_manual_item(
    conn: &mut PgConnection,
    tid: &str,
    order_id: &str,
    name: &str,
    qty: i64,
    price: Decimal,
    cost: Decimal,
    cost_type: &str,
) -> RepoResult<()> {
    sqlx::query(sqlx::AssertSqlSafe(format!(
        r#"INSERT INTO "OrderItem"
             (tenant_id, id, "orderId", "productId", "variantId",
              quantity, price, "isManual", "manualName",
              "costSnapshot", "costType", "createdAt")
           VALUES ($1::uuid, $2, $3, NULL, NULL, $4, $5::numeric,
                   true, $6, $7::numeric, $8, {NOW})"#
    )))
    .bind(tid)
    .bind(uuid::Uuid::new_v4().to_string())
    .bind(order_id)
    .bind(qty)
    .bind(logic::money2(price))
    .bind(name)
    .bind(logic::money2(cost))
    .bind(cost_type)
    .execute(conn)
    .await
    .map_err(repo::db_err)?;
    Ok(())
}

pub async fn delete_item(
    conn: &mut PgConnection,
    tid: &str,
    order_id: &str,
    item_id: &str,
    manual_only: bool,
) -> RepoResult<bool> {
    let sql = if manual_only {
        r#"DELETE FROM "OrderItem" WHERE tenant_id = $1::uuid
             AND "orderId" = $2 AND id = $3 AND "isManual" = true
             AND "productId" IS NULL RETURNING id"#
    } else {
        r#"DELETE FROM "OrderItem" WHERE tenant_id = $1::uuid
             AND "orderId" = $2 AND id = $3 RETURNING id"#
    };
    let done: Option<String> = sqlx::query_scalar(sql)
        .bind(tid)
        .bind(order_id)
        .bind(item_id)
        .fetch_optional(conn)
        .await
        .map_err(repo::db_err)?;
    Ok(done.is_some())
}

pub struct ActiveReturn {
    pub display_id: String,
    pub typ: String,
    pub items: Value,
    pub created_recent: bool,
}

pub async fn active_returns(
    conn: &mut PgConnection,
    tid: &str,
    order_id: &str,
) -> RepoResult<Vec<ActiveReturn>> {
    let rows: Vec<(String, String, Value, bool)> = sqlx::query_as(
        r#"SELECT r."displayId", r.type::text, r.items,
                  r."createdAt" >= (now() AT TIME ZONE 'UTC')
                    - interval '60 seconds'
           FROM "Return" r
           WHERE r.tenant_id = $1::uuid AND r."orderId" = $2
             AND r.status::text <> 'CLOSED'
           ORDER BY r."createdAt" DESC, r.id DESC"#,
    )
    .bind(tid)
    .bind(order_id)
    .fetch_all(conn)
    .await
    .map_err(repo::db_err)?;
    Ok(rows
        .into_iter()
        .map(|r| ActiveReturn {
            display_id: r.0,
            typ: r.1,
            items: r.2,
            created_recent: r.3,
        })
        .collect())
}

pub async fn insert_return(
    conn: &mut PgConnection,
    tid: &str,
    order_id: &str,
    items: &Value,
    reason: Option<&str>,
) -> RepoResult<Value> {
    let ds: String =
        sqlx::query_scalar("SELECT to_char(now() AT TIME ZONE 'Asia/Dhaka', 'YYMMDD')")
            .fetch_one(&mut *conn)
            .await
            .map_err(repo::db_err)?;
    let tenant = uuid::Uuid::parse_str(tid).map_err(|_| repo::db_err(sqlx::Error::RowNotFound))?;
    let seq = ecomate_db::mint::mint_named_counter(
        conn,
        tenant,
        "ReturnCounter",
        &ds,
        &[ecomate_db::mint::MintTarget::new(
            "Return",
            "displayId",
            format!("RTN-{ds}-"),
        )],
    )
    .await
    .map_err(repo::db_err)?;
    let display = format!("RTN-{ds}-{seq:04}");
    let row: Value = sqlx::query_scalar(sqlx::AssertSqlSafe(format!(
        r#"INSERT INTO "Return"
             (tenant_id, id, "orderId", "displayId", type, status,
              source, items, reason, "stockReconciled",
              "createdAt", "updatedAt")
           VALUES ($1::uuid, gen_random_uuid()::text, $2, $3,
                   'PARTIAL'::"ReturnType", 'REQUESTED'::"ReturnStatus",
                   'STAFF'::"ReturnSource", $4::jsonb, $5, false,
                   {NOW}, {NOW})
           RETURNING jsonb_build_object(
             'id', id, 'orderId', "orderId", 'displayId', "displayId",
             'type', type::text, 'status', status::text,
             'source', source::text, 'items', items, 'reason', reason,
             'stockReconciled', "stockReconciled",
             'createdAt', to_char("createdAt" AT TIME ZONE 'UTC', {TS}),
             'updatedAt', to_char("updatedAt" AT TIME ZONE 'UTC', {TS}))"#
    )))
    .bind(tid)
    .bind(order_id)
    .bind(&display)
    .bind(items.to_string())
    .bind(reason)
    .fetch_one(conn)
    .await
    .map_err(repo::db_err)?;
    Ok(row)
}
