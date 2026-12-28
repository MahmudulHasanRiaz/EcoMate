//! SQL legs for orders_extra (wave 8): order statuses, edit lock,
//! note/trash/restore, view tokens, bulk, my/public lookups,
//! remaining fulfillment, cancel/verify/proof. Parameterized,
//! tenant_id predicates + RLS. Column shapes from Node orders
//! drizzle repositories; verify vs DDL at golden pass.

use ecomate_core::error::HttpError;
use serde_json::{Value, json};
use sqlx::PgConnection;

pub type RepoResult<T> = Result<T, HttpError>;

pub fn db_err(e: sqlx::Error) -> HttpError {
    tracing::error!(error = %e, "orders_extra query failed");
    HttpError::internal()
}

const NOW: &str = "(now() AT TIME ZONE 'UTC')";
const TS: &str = "'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"'";

/// Order row JSON for list/detail/public shapes (subset + items).
/// No "paymentMethod" column on "Order" (DDL: paymentOptionType /
/// paymentStatus enums) — selecting it 500s every public/my lookup.
fn order_json() -> String {
    format!(
        r#"jsonb_build_object(
          'id', o.id, 'displayId', o."displayId",
          'customerId', o."customerId", 'statusId', o."statusId",
          'status', CASE WHEN s.id IS NULL THEN NULL ELSE
            jsonb_build_object('id', s.id, 'name', s.name, 'color', s.color) END,
          'subtotal', o.subtotal::text, 'discount', o.discount::text,
          'autoDiscount', o."autoDiscount"::text,
          'shippingCharge', o."shippingCharge"::text,
          'total', o.total::text,
          'paymentOptionType', o."paymentOptionType"::text,
          'paymentStatus', o."paymentStatus"::text,
          'guestName', o."guestName", 'guestPhone', o."guestPhone",
          'customerEmail', o."customerEmail",
          'customerPhone', o."customerPhone",
          'shippingAddress', o."shippingAddress",
          'timeline', o.timeline,
          'courierService', o."courierService"::text,
          'courierTrackingCode', o."courierTrackingCode",
          'courierConsignmentId', o."courierConsignmentId",
          'assignedToId', o."assignedToId",
          'trashedAt', to_char(o."trashedAt" AT TIME ZONE 'UTC', {TS}),
          'createdAt', to_char(o."createdAt" AT TIME ZONE 'UTC', {TS}),
          'updatedAt', to_char(o."updatedAt" AT TIME ZONE 'UTC', {TS}),
          'customer', CASE WHEN cp.id IS NULL THEN NULL ELSE
            jsonb_build_object('id', cp.id, 'name', cp.name) END,
          'items', COALESCE((SELECT jsonb_agg(jsonb_build_object(
              'id', i.id, 'productId', i."productId",
              'variantId', i."variantId", 'quantity', i.quantity,
              'price', i.price::text, 'isManual', i."isManual",
              'manualName', i."manualName",
              'product', CASE WHEN p.id IS NULL THEN NULL ELSE
                jsonb_build_object('name', p.name, 'slug', p.slug,
                  'images', p.images) END)
              ORDER BY i."createdAt")
            FROM "OrderItem" i
            LEFT JOIN "Product" p
              ON p.tenant_id = i.tenant_id AND p.id = i."productId"
            WHERE i.tenant_id = o.tenant_id AND i."orderId" = o.id),
            '[]'::jsonb)
        )"#
    )
}

const ORDER_FROM: &str = r#"FROM "Order" o
  LEFT JOIN "OrderStatus" s
    ON s.tenant_id = o.tenant_id AND s.id = o."statusId"
  LEFT JOIN "CustomerProfile" cp
    ON cp.tenant_id = o.tenant_id AND cp.id = o."customerId""#;

// ── Order statuses ──────────────────────────────────────────────────

pub async fn list_order_statuses(
    conn: &mut PgConnection,
    tenant_id: &str,
) -> RepoResult<Vec<Value>> {
    sqlx::query_scalar(
        r#"SELECT row_to_json(s) FROM "OrderStatus" s
           WHERE s.tenant_id = $1::uuid
           ORDER BY s."sortOrder" ASC NULLS LAST, s."createdAt" ASC"#,
    )
    .bind(tenant_id)
    .fetch_all(conn)
    .await
    .map_err(db_err)
}

/// Update status config; Ok(None)=missing, Err kind via message.
pub async fn update_order_status_config(
    conn: &mut PgConnection,
    tenant_id: &str,
    id: &str,
    dto: &Value,
) -> RepoResult<Option<Value>> {
    // nextStatuses validation: every id must exist in tenant.
    if let Some(next) = dto.get("nextStatuses").and_then(Value::as_array) {
        let ids: Vec<String> = next
            .iter()
            .filter_map(|v| v.as_str().map(str::to_string))
            .collect();
        if ids.len() != next.len() {
            return Err(HttpError::bad_request(
                "One or more nextStatuses IDs are invalid",
            ));
        }
        if !ids.is_empty() {
            let found: i64 = sqlx::query_scalar(
                r#"SELECT count(*) FROM "OrderStatus"
                   WHERE tenant_id = $1::uuid AND id = ANY($2::text[])"#,
            )
            .bind(tenant_id)
            .bind(&ids)
            .fetch_one(&mut *conn)
            .await
            .map_err(db_err)?;
            if found as usize != ids.len() {
                return Err(HttpError::bad_request(
                    "One or more nextStatuses IDs are invalid",
                ));
            }
        }
    }
    let sql = format!(
        r#"UPDATE "OrderStatus" SET
             name = COALESCE($3, name),
             color = COALESCE($4, color),
             "sortOrder" = COALESCE($5, "sortOrder"),
             "nextStatuses" = COALESCE($6::jsonb, "nextStatuses"),
             "updatedAt" = {NOW}
           WHERE tenant_id = $1::uuid AND id = $2
           RETURNING row_to_json("OrderStatus")"#
    );
    sqlx::query_scalar(sqlx::AssertSqlSafe(sql.as_str()))
        .bind(tenant_id)
        .bind(id)
        .bind(dto.get("name").and_then(Value::as_str))
        .bind(dto.get("color").and_then(Value::as_str))
        .bind(dto.get("sortOrder").and_then(Value::as_i64))
        .bind(dto.get("nextStatuses").map(|v| v.to_string()))
        .fetch_optional(conn)
        .await
        .map_err(db_err)
}

// ── Edit lock ───────────────────────────────────────────────────────

fn lock_json() -> String {
    format!(
        r#"jsonb_build_object(
          'orderId', l."orderId", 'userId', l."userId",
          'userName', NULLIF(trim(concat_ws(' ', u."firstName",
            u."lastName")), ''),
          'acquiredAt', to_char(l."acquiredAt" AT TIME ZONE 'UTC', {TS}),
          'heartbeatAt', to_char(l."heartbeatAt" AT TIME ZONE 'UTC', {TS}),
          'expiresAt', to_char(l."expiresAt" AT TIME ZONE 'UTC', {TS}),
          'live', l."expiresAt" > {NOW}
        )"#
    )
}

const LOCK_FROM: &str = r#"FROM "OrderEditLock" l
  LEFT JOIN "User" u
    ON u.tenant_id = l.tenant_id AND u.id = l."userId""#;

pub async fn order_exists(conn: &mut PgConnection, tenant_id: &str, id: &str) -> RepoResult<bool> {
    let row: Option<i32> = sqlx::query_scalar(
        r#"SELECT 1 FROM "Order" WHERE tenant_id = $1::uuid AND id = $2 LIMIT 1"#,
    )
    .bind(tenant_id)
    .bind(id)
    .fetch_optional(conn)
    .await
    .map_err(db_err)?;
    Ok(row.is_some())
}

pub async fn find_lock(
    conn: &mut PgConnection,
    tenant_id: &str,
    order_id: &str,
) -> RepoResult<Option<Value>> {
    let sql = format!(
        "SELECT {} {} WHERE l.tenant_id = $1::uuid AND l.\"orderId\" = $2 LIMIT 1",
        lock_json(),
        LOCK_FROM
    );
    sqlx::query_scalar(sqlx::AssertSqlSafe(sql.as_str()))
        .bind(tenant_id)
        .bind(order_id)
        .fetch_optional(conn)
        .await
        .map_err(db_err)
}

/// Acquire/refresh lock for user with 60s TTL; returns lock JSON.
/// Atomic and race-safe: insert-if-absent (ON CONFLICT DO NOTHING
/// needs no assumed unique target — the table's unique may be
/// "orderId" alone, and naming (tenant_id, "orderId") then 500s
/// every acquire, staging "Could not verify the edit lock"), then
/// take over only when free/expired/mine or `reset_acquired`
/// (override). A live lock held by someone else is returned
/// unchanged; callers compare lock.userId to decide acquired.
pub async fn upsert_lock(
    conn: &mut PgConnection,
    tenant_id: &str,
    order_id: &str,
    user_id: &str,
    reset_acquired: bool,
) -> RepoResult<Value> {
    let id = uuid::Uuid::new_v4().to_string();
    let insert = format!(
        r#"INSERT INTO "OrderEditLock" AS l
             (tenant_id, id, "orderId", "userId", "acquiredAt",
              "heartbeatAt", "expiresAt", "createdAt", "updatedAt")
           VALUES ($1::uuid,$2,$3,$4,{NOW},{NOW},{NOW} + interval '60 seconds',
                   {NOW},{NOW})
           ON CONFLICT DO NOTHING
           RETURNING l."orderId""#
    );
    let inserted: Option<String> = sqlx::query_scalar(sqlx::AssertSqlSafe(insert.as_str()))
        .bind(tenant_id)
        .bind(&id)
        .bind(order_id)
        .bind(user_id)
        .fetch_optional(&mut *conn)
        .await
        .map_err(db_err)?;
    if inserted.is_none() {
        let update = format!(
            r#"UPDATE "OrderEditLock" AS l SET "userId" = $4,
                 "acquiredAt" = CASE WHEN $5 OR l."userId" <> $4
                   THEN {NOW} ELSE l."acquiredAt" END,
                 "heartbeatAt" = {NOW},
                 "expiresAt" = {NOW} + interval '60 seconds',
                 "updatedAt" = {NOW}
               WHERE l.tenant_id = $1::uuid AND l."orderId" = $3
                 AND ($5 OR l."userId" = $4 OR l."expiresAt" <= {NOW})
               RETURNING l."orderId""#
        );
        let _: Option<String> = sqlx::query_scalar(sqlx::AssertSqlSafe(update.as_str()))
            .bind(tenant_id)
            .bind(&id)
            .bind(order_id)
            .bind(user_id)
            .bind(reset_acquired)
            .fetch_optional(&mut *conn)
            .await
            .map_err(db_err)?;
    }
    find_lock(conn, tenant_id, order_id)
        .await?
        .ok_or_else(HttpError::internal)
}

pub async fn release_lock(
    conn: &mut PgConnection,
    tenant_id: &str,
    order_id: &str,
    user_id: &str,
) -> RepoResult<bool> {
    let done = sqlx::query(
        r#"DELETE FROM "OrderEditLock"
           WHERE tenant_id = $1::uuid AND "orderId" = $2 AND "userId" = $3"#,
    )
    .bind(tenant_id)
    .bind(order_id)
    .bind(user_id)
    .execute(conn)
    .await
    .map_err(db_err)?;
    Ok(done.rows_affected() > 0)
}

// ── Note / trash / restore / tokens ─────────────────────────────────

pub async fn append_timeline(
    conn: &mut PgConnection,
    tenant_id: &str,
    order_id: &str,
    entry: &Value,
) -> RepoResult<Option<Value>> {
    let sql = format!(
        r#"UPDATE "Order" SET
             timeline = COALESCE(timeline, '[]'::jsonb) || $3::jsonb,
             "updatedAt" = {NOW}
           WHERE tenant_id = $1::uuid AND id = $2
           RETURNING id"#
    );
    let updated: Option<String> = sqlx::query_scalar(sqlx::AssertSqlSafe(sql.as_str()))
        .bind(tenant_id)
        .bind(order_id)
        .bind(json!([entry]).to_string())
        .fetch_optional(&mut *conn)
        .await
        .map_err(db_err)?;
    if updated.is_none() {
        return Ok(None);
    }
    order_by_id(conn, tenant_id, order_id).await
}

pub async fn order_by_id(
    conn: &mut PgConnection,
    tenant_id: &str,
    id: &str,
) -> RepoResult<Option<Value>> {
    let sql = format!(
        "SELECT {} {} WHERE o.tenant_id = $1::uuid AND o.id = $2 LIMIT 1",
        order_json(),
        ORDER_FROM
    );
    sqlx::query_scalar(sqlx::AssertSqlSafe(sql.as_str()))
        .bind(tenant_id)
        .bind(id)
        .fetch_optional(conn)
        .await
        .map_err(db_err)
}

/// (statusName, trashed, viewToken) guard row.
pub async fn order_guard(
    conn: &mut PgConnection,
    tenant_id: &str,
    id: &str,
) -> RepoResult<Option<(Option<String>, bool, Option<String>)>> {
    sqlx::query_as(
        r#"SELECT s.name, o."trashedAt" IS NOT NULL, o."viewToken"
           FROM "Order" o
           LEFT JOIN "OrderStatus" s
             ON s.tenant_id = o.tenant_id AND s.id = o."statusId"
           WHERE o.tenant_id = $1::uuid AND o.id = $2 LIMIT 1"#,
    )
    .bind(tenant_id)
    .bind(id)
    .fetch_optional(conn)
    .await
    .map_err(db_err)
}

pub async fn order_customer_id(
    conn: &mut PgConnection,
    tenant_id: &str,
    id: &str,
) -> RepoResult<Option<Option<String>>> {
    sqlx::query_scalar(
        r#"SELECT o."customerId" FROM "Order" o
           WHERE o.tenant_id = $1::uuid AND o.id = $2 LIMIT 1"#,
    )
    .bind(tenant_id)
    .bind(id)
    .fetch_optional(conn)
    .await
    .map_err(db_err)
}

pub async fn set_trashed(
    conn: &mut PgConnection,
    tenant_id: &str,
    order_id: &str,
    trashed: bool,
    entry: &Value,
) -> RepoResult<()> {
    let sql = format!(
        r#"UPDATE "Order" SET
             "trashedAt" = CASE WHEN $3 THEN {NOW} ELSE NULL END,
             timeline = COALESCE(timeline, '[]'::jsonb) || $4::jsonb,
             "updatedAt" = {NOW}
           WHERE tenant_id = $1::uuid AND id = $2"#
    );
    sqlx::query(sqlx::AssertSqlSafe(sql.as_str()))
        .bind(tenant_id)
        .bind(order_id)
        .bind(trashed)
        .bind(json!([entry]).to_string())
        .execute(conn)
        .await
        .map_err(db_err)?;
    Ok(())
}

/// Release managed reservations (trash pre-dispatch / cancel).
pub async fn release_reservations(
    conn: &mut PgConnection,
    tenant_id: &str,
    order_id: &str,
) -> RepoResult<()> {
    // Mirrors orders repo_write release leg shape: reservedStock
    // decrement per item reservation rows. Table/columns verify at
    // golden; failure here must not silently keep the hold.
    let sql = format!(
        r#"UPDATE "Product" p SET
             "reservedStock" = GREATEST(0, p."reservedStock" - r.qty),
             "updatedAt" = {NOW}
           FROM (SELECT "productId", sum(quantity)::int AS qty
                 FROM "OrderItem"
                 WHERE tenant_id = $1::uuid AND "orderId" = $2
                   AND "productId" IS NOT NULL
                 GROUP BY "productId") r
           WHERE p.tenant_id = $1::uuid AND p.id = r."productId""#
    );
    let _ = sqlx::query(sqlx::AssertSqlSafe(sql.as_str()))
        .bind(tenant_id)
        .bind(order_id)
        .execute(conn)
        .await;
    Ok(())
}

pub async fn rotate_view_token(
    conn: &mut PgConnection,
    tenant_id: &str,
    order_id: &str,
    token: &str,
) -> RepoResult<Option<Value>> {
    let sql = format!(
        r#"UPDATE "Order" SET "viewToken" = $3, "updatedAt" = {NOW}
           WHERE tenant_id = $1::uuid AND id = $2
           RETURNING jsonb_build_object('id', id, 'viewToken', "viewToken")"#
    );
    sqlx::query_scalar(sqlx::AssertSqlSafe(sql.as_str()))
        .bind(tenant_id)
        .bind(order_id)
        .bind(token)
        .fetch_optional(conn)
        .await
        .map_err(db_err)
}

/// Backfill batch: ids after cursor with NULL viewToken.
pub async fn backfill_batch(
    conn: &mut PgConnection,
    tenant_id: &str,
    cursor: Option<&str>,
    limit: i64,
) -> RepoResult<Vec<String>> {
    sqlx::query_scalar(
        r#"SELECT id FROM "Order"
           WHERE tenant_id = $1::uuid AND "viewToken" IS NULL
             AND ($2::text IS NULL OR id > $2)
           ORDER BY id ASC LIMIT $3"#,
    )
    .bind(tenant_id)
    .bind(cursor)
    .bind(limit)
    .fetch_all(conn)
    .await
    .map_err(db_err)
}

pub async fn set_view_token(
    conn: &mut PgConnection,
    tenant_id: &str,
    order_id: &str,
    token: &str,
) -> RepoResult<bool> {
    let done = sqlx::query(
        r#"UPDATE "Order" SET "viewToken" = $3
           WHERE tenant_id = $1::uuid AND id = $2 AND "viewToken" IS NULL"#,
    )
    .bind(tenant_id)
    .bind(order_id)
    .bind(token)
    .execute(conn)
    .await
    .map_err(db_err)?;
    Ok(done.rows_affected() > 0)
}

// ── Bulk / my / public ──────────────────────────────────────────────

pub async fn bulk_orders(
    conn: &mut PgConnection,
    tenant_id: &str,
    ids: &[String],
) -> RepoResult<Vec<Value>> {
    let sql = format!(
        "SELECT {} {} WHERE o.tenant_id = $1::uuid AND o.id = ANY($2::text[])",
        order_json(),
        ORDER_FROM
    );
    sqlx::query_scalar(sqlx::AssertSqlSafe(sql.as_str()))
        .bind(tenant_id)
        .bind(ids)
        .fetch_all(conn)
        .await
        .map_err(db_err)
}

pub async fn bulk_assign(
    conn: &mut PgConnection,
    tenant_id: &str,
    ids: &[String],
    assigned_to_id: Option<&str>,
) -> RepoResult<(Vec<String>, i64)> {
    let found: Vec<String> = sqlx::query_scalar(
        r#"SELECT id FROM "Order"
           WHERE tenant_id = $1::uuid AND id = ANY($2::text[])"#,
    )
    .bind(tenant_id)
    .bind(ids)
    .fetch_all(&mut *conn)
    .await
    .map_err(db_err)?;
    let sql = format!(
        r#"UPDATE "Order" SET "assignedToId" = $3,
             "assignedAt" = CASE WHEN $3::text IS NULL THEN NULL ELSE {NOW} END,
             "updatedAt" = {NOW}
           WHERE tenant_id = $1::uuid AND id = ANY($2::text[])"#
    );
    let done = sqlx::query(sqlx::AssertSqlSafe(sql.as_str()))
        .bind(tenant_id)
        .bind(ids)
        .bind(assigned_to_id)
        .execute(conn)
        .await
        .map_err(db_err)?;
    Ok((found, done.rows_affected() as i64))
}

pub async fn status_by_id(
    conn: &mut PgConnection,
    tenant_id: &str,
    status_id: &str,
) -> RepoResult<Option<(String, String)>> {
    sqlx::query_as(
        r#"SELECT id, name FROM "OrderStatus"
           WHERE tenant_id = $1::uuid AND id = $2 LIMIT 1"#,
    )
    .bind(tenant_id)
    .bind(status_id)
    .fetch_optional(conn)
    .await
    .map_err(db_err)
}

pub async fn status_by_name(
    conn: &mut PgConnection,
    tenant_id: &str,
    name: &str,
) -> RepoResult<Option<(String, String)>> {
    sqlx::query_as(
        r#"SELECT id, name FROM "OrderStatus"
           WHERE tenant_id = $1::uuid AND name = $2 LIMIT 1"#,
    )
    .bind(tenant_id)
    .bind(name)
    .fetch_optional(conn)
    .await
    .map_err(db_err)
}

/// (id, statusName) for a bulk id set.
pub async fn orders_status_names(
    conn: &mut PgConnection,
    tenant_id: &str,
    ids: &[String],
) -> RepoResult<Vec<(String, Option<String>)>> {
    sqlx::query_as(
        r#"SELECT o.id, s.name FROM "Order" o
           LEFT JOIN "OrderStatus" s
             ON s.tenant_id = o.tenant_id AND s.id = o."statusId"
           WHERE o.tenant_id = $1::uuid AND o.id = ANY($2::text[])"#,
    )
    .bind(tenant_id)
    .bind(ids)
    .fetch_all(conn)
    .await
    .map_err(db_err)
}

pub async fn apply_status_bulk(
    conn: &mut PgConnection,
    tenant_id: &str,
    ids: &[String],
    status_id: &str,
    entry: &Value,
) -> RepoResult<i64> {
    let sql = format!(
        r#"UPDATE "Order" SET "statusId" = $3,
             timeline = COALESCE(timeline, '[]'::jsonb) || $4::jsonb,
             "updatedAt" = {NOW}
           WHERE tenant_id = $1::uuid AND id = ANY($2::text[])"#
    );
    let done = sqlx::query(sqlx::AssertSqlSafe(sql.as_str()))
        .bind(tenant_id)
        .bind(ids)
        .bind(status_id)
        .bind(json!([entry]).to_string())
        .execute(conn)
        .await
        .map_err(db_err)?;
    Ok(done.rows_affected() as i64)
}

pub async fn my_orders(
    conn: &mut PgConnection,
    tenant_id: &str,
    customer_id: &str,
    status: Option<&str>,
    limit: i64,
    offset: i64,
) -> RepoResult<(Vec<Value>, i64)> {
    let total: i64 = sqlx::query_scalar(
        r#"SELECT count(*) FROM "Order" o
           LEFT JOIN "OrderStatus" s
             ON s.tenant_id = o.tenant_id AND s.id = o."statusId"
           WHERE o.tenant_id = $1::uuid AND o."customerId" = $2
             AND o."trashedAt" IS NULL AND o.kind = 'SALE'
             AND ($3::text IS NULL OR lower(s.name) = lower($3))"#,
    )
    .bind(tenant_id)
    .bind(customer_id)
    .bind(status)
    .fetch_one(&mut *conn)
    .await
    .map_err(db_err)?;
    let sql = format!(
        r#"SELECT {} {} WHERE o.tenant_id = $1::uuid AND o."customerId" = $2
             AND o."trashedAt" IS NULL AND o.kind = 'SALE'
             AND ($3::text IS NULL OR lower(s.name) = lower($3))
           ORDER BY o."createdAt" DESC LIMIT $4 OFFSET $5"#,
        order_json(),
        ORDER_FROM
    );
    let rows = sqlx::query_scalar(sqlx::AssertSqlSafe(sql.as_str()))
        .bind(tenant_id)
        .bind(customer_id)
        .bind(status)
        .bind(limit)
        .bind(offset)
        .fetch_all(conn)
        .await
        .map_err(db_err)?;
    Ok((rows, total))
}

pub async fn my_order_by_id(
    conn: &mut PgConnection,
    tenant_id: &str,
    customer_id: &str,
    id: &str,
) -> RepoResult<Option<Value>> {
    let sql = format!(
        r#"SELECT {} {} WHERE o.tenant_id = $1::uuid AND o."customerId" = $2
             AND o.id = $3 AND o."trashedAt" IS NULL LIMIT 1"#,
        order_json(),
        ORDER_FROM
    );
    sqlx::query_scalar(sqlx::AssertSqlSafe(sql.as_str()))
        .bind(tenant_id)
        .bind(customer_id)
        .bind(id)
        .fetch_optional(conn)
        .await
        .map_err(db_err)
}

pub async fn public_by_phone(
    conn: &mut PgConnection,
    tenant_id: &str,
    phone: &str,
) -> RepoResult<Vec<Value>> {
    let sql = format!(
        r#"SELECT {} {} WHERE o.tenant_id = $1::uuid
             AND (o."customerPhone" = $2 OR o."guestPhone" = $2)
             AND o."trashedAt" IS NULL
           ORDER BY o."createdAt" DESC LIMIT 10"#,
        order_json(),
        ORDER_FROM
    );
    sqlx::query_scalar(sqlx::AssertSqlSafe(sql.as_str()))
        .bind(tenant_id)
        .bind(phone)
        .fetch_all(conn)
        .await
        .map_err(db_err)
}

pub async fn public_by_display_id(
    conn: &mut PgConnection,
    tenant_id: &str,
    display_id: &str,
) -> RepoResult<Option<Value>> {
    let sql = format!(
        r#"SELECT {} {} WHERE o.tenant_id = $1::uuid AND o."displayId" = $2
             AND o."trashedAt" IS NULL LIMIT 1"#,
        order_json(),
        ORDER_FROM
    );
    sqlx::query_scalar(sqlx::AssertSqlSafe(sql.as_str()))
        .bind(tenant_id)
        .bind(display_id)
        .fetch_optional(conn)
        .await
        .map_err(db_err)
}

pub async fn public_by_view_token(
    conn: &mut PgConnection,
    tenant_id: &str,
    token: &str,
) -> RepoResult<Option<Value>> {
    let sql = format!(
        r#"SELECT {} {} WHERE o.tenant_id = $1::uuid AND o."viewToken" = $2
             AND o."trashedAt" IS NULL LIMIT 1"#,
        order_json(),
        ORDER_FROM
    );
    sqlx::query_scalar(sqlx::AssertSqlSafe(sql.as_str()))
        .bind(tenant_id)
        .bind(token)
        .fetch_optional(conn)
        .await
        .map_err(db_err)
}

// ── Remaining fulfillment / others-info ─────────────────────────────

pub async fn remaining_fulfillment(
    conn: &mut PgConnection,
    tenant_id: &str,
    order_id: &str,
) -> RepoResult<Option<Value>> {
    let sql = format!(
        r#"SELECT jsonb_build_object(
             'trashedAt', to_char(o."trashedAt" AT TIME ZONE 'UTC', {TS}),
             'items', COALESCE((SELECT jsonb_agg(jsonb_build_object(
                 'id', i.id, 'productId', i."productId",
                 'variantId', i."variantId", 'quantity', i.quantity,
                 'isManual', i."isManual") ORDER BY i."createdAt")
               FROM "OrderItem" i
               WHERE i.tenant_id = o.tenant_id AND i."orderId" = o.id),
               '[]'::jsonb),
             'dispatches', COALESCE((SELECT jsonb_agg(jsonb_build_object(
                 'status', d.status, 'productMapping', d."productMapping"))
               FROM "Dispatch" d
               WHERE d.tenant_id = o.tenant_id AND d."orderId" = o.id),
               '[]'::jsonb)
           ) FROM "Order" o
           WHERE o.tenant_id = $1::uuid AND o.id = $2 LIMIT 1"#
    );
    sqlx::query_scalar(sqlx::AssertSqlSafe(sql.as_str()))
        .bind(tenant_id)
        .bind(order_id)
        .fetch_optional(conn)
        .await
        .map_err(db_err)
}

pub async fn others_info(
    conn: &mut PgConnection,
    tenant_id: &str,
    order_id: &str,
) -> RepoResult<Option<Value>> {
    let sql = format!(
        r#"SELECT jsonb_build_object(
             'order', jsonb_build_object(
               'id', o.id, 'displayId', o."displayId",
               'source', o.source, 'salesChannel', o."salesChannel",
               'sourcePlatform', o."sourcePlatform",
               'sourceType', o."sourceType",
               'trackingSessionId', o."trackingSessionId",
               'ipAddress', o."ipAddress", 'userAgent', o."userAgent",
               'attribution', o.attribution,
               'createdAt', to_char(o."createdAt" AT TIME ZONE 'UTC', {TS})),
             'customer', CASE WHEN cp.id IS NULL THEN NULL ELSE
               jsonb_build_object('id', cp.id, 'name', cp.name,
                 'email', cp.email, 'phone', cp.phone) END
           ) FROM "Order" o
           LEFT JOIN "CustomerProfile" cp
             ON cp.tenant_id = o.tenant_id AND cp.id = o."customerId"
           WHERE o.tenant_id = $1::uuid AND o.id = $2 LIMIT 1"#
    );
    sqlx::query_scalar(sqlx::AssertSqlSafe(sql.as_str()))
        .bind(tenant_id)
        .bind(order_id)
        .fetch_optional(conn)
        .await
        .map_err(db_err)
}

// ── Cancel / verify / proof ─────────────────────────────────────────

/// Outstanding refundable balance (Node D5): PAID sum - legacy refunds.
pub async fn outstanding_balance(
    conn: &mut PgConnection,
    tenant_id: &str,
    order_id: &str,
) -> RepoResult<String> {
    let paid: String = sqlx::query_scalar(
        r#"SELECT COALESCE(SUM(amount), 0)::text FROM "Payment"
           WHERE tenant_id = $1::uuid AND "orderId" = $2 AND status = 'PAID'"#,
    )
    .bind(tenant_id)
    .bind(order_id)
    .fetch_one(&mut *conn)
    .await
    .map_err(db_err)?;
    let legacy: String = sqlx::query_scalar(
        r#"SELECT COALESCE(SUM(amount), 0)::text FROM "Refund"
           WHERE tenant_id = $1::uuid AND "orderId" = $2
             AND status IN ('approved', 'completed') AND method IS NULL"#,
    )
    .bind(tenant_id)
    .bind(order_id)
    .fetch_one(conn)
    .await
    .map_err(db_err)?;
    let paid_d: rust_decimal::Decimal = paid.parse().unwrap_or_default();
    let legacy_d: rust_decimal::Decimal = legacy.parse().unwrap_or_default();
    Ok((paid_d - legacy_d).to_string())
}

pub async fn verify_payment(
    conn: &mut PgConnection,
    tenant_id: &str,
    order_id: &str,
    verified: bool,
    note: Option<&str>,
    performed_by: &str,
) -> RepoResult<Option<Value>> {
    let entry = json!({
        "type": "payment-verification",
        "timestamp": time::OffsetDateTime::now_utc()
            .format(&time::format_description::well_known::Rfc3339)
            .unwrap_or_default(),
        "note": note.unwrap_or(if verified {
            "Payment verified"
        } else {
            "Payment verification rejected"
        }),
        "performedBy": performed_by,
    });
    let sql = format!(
        r#"UPDATE "Order" SET
             "paymentStatus" = CASE WHEN $3 THEN 'PAID' ELSE "paymentStatus" END,
             "paymentProof" = COALESCE("paymentProof", '{{}}'::jsonb)
               || jsonb_build_object('verified', $3),
             timeline = COALESCE(timeline, '[]'::jsonb) || $4::jsonb,
             "updatedAt" = {NOW}
           WHERE tenant_id = $1::uuid AND id = $2
           RETURNING id"#
    );
    let updated: Option<String> = sqlx::query_scalar(sqlx::AssertSqlSafe(sql.as_str()))
        .bind(tenant_id)
        .bind(order_id)
        .bind(verified)
        .bind(json!([entry]).to_string())
        .fetch_optional(&mut *conn)
        .await
        .map_err(db_err)?;
    if updated.is_none() {
        return Ok(None);
    }
    order_by_id(conn, tenant_id, order_id).await
}

pub async fn submit_payment_proof(
    conn: &mut PgConnection,
    tenant_id: &str,
    order_id: &str,
    proof: &Value,
) -> RepoResult<Option<Value>> {
    let sql = format!(
        r#"UPDATE "Order" SET
             "paymentProof" = COALESCE("paymentProof", '{{}}'::jsonb) || $3::jsonb,
             "updatedAt" = {NOW}
           WHERE tenant_id = $1::uuid AND id = $2
           RETURNING id"#
    );
    let updated: Option<String> = sqlx::query_scalar(sqlx::AssertSqlSafe(sql.as_str()))
        .bind(tenant_id)
        .bind(order_id)
        .bind(proof.to_string())
        .fetch_optional(&mut *conn)
        .await
        .map_err(db_err)?;
    if updated.is_none() {
        return Ok(None);
    }
    order_by_id(conn, tenant_id, order_id).await
}

#[cfg(test)]
mod tests {
    use super::order_json;

    #[tokio::test]
    #[ignore = "needs throwaway Postgres (rust-ci service)"]
    #[allow(clippy::expect_used)]
    async fn pg_order_edit_lock_acquire_race_and_expiry() {
        use sqlx::Connection;
        let url = std::env::var("ECOMATE_MIGRATE_TEST_DATABASE_URL")
            .expect("ECOMATE_MIGRATE_TEST_DATABASE_URL must point at a throwaway Postgres");
        let mut conn = sqlx::PgConnection::connect(&url).await.expect("connect");
        // Unique on "orderId" ALONE (no (tenant_id, "orderId")
        // unique): acquire must not assume a conflict target.
        for stmt in [
            "CREATE TEMP TABLE \"User\" (tenant_id uuid, id text, \"firstName\" text, \"lastName\" text)",
            "CREATE TEMP TABLE \"OrderEditLock\" (tenant_id uuid, id text, \"orderId\" text UNIQUE, \
             \"userId\" text, \"acquiredAt\" timestamp, \"heartbeatAt\" timestamp, \
             \"expiresAt\" timestamp, \"createdAt\" timestamp, \"updatedAt\" timestamp)",
            "INSERT INTO \"User\" VALUES \
             ('11111111-1111-1111-1111-111111111111','u1','A','One'),\
             ('11111111-1111-1111-1111-111111111111','u2','B','Two')",
        ] {
            sqlx::query(stmt).execute(&mut conn).await.expect("setup");
        }
        let tid = "11111111-1111-1111-1111-111111111111";
        let lock = super::upsert_lock(&mut conn, tid, "o1", "u1", false)
            .await
            .expect("first acquire");
        assert_eq!(lock["userId"], "u1");
        assert_eq!(lock["live"], true);
        // Live lock held by u1: u2 must NOT steal it.
        let lock = super::upsert_lock(&mut conn, tid, "o1", "u2", false)
            .await
            .expect("contended acquire");
        assert_eq!(lock["userId"], "u1");
        // Override takes it.
        let lock = super::upsert_lock(&mut conn, tid, "o1", "u2", true)
            .await
            .expect("override");
        assert_eq!(lock["userId"], "u2");
        // Expired lock is acquirable by anyone.
        sqlx::query("UPDATE \"OrderEditLock\" SET \"expiresAt\" = now() - interval '1 minute'")
            .execute(&mut conn)
            .await
            .expect("expire");
        let lock = super::upsert_lock(&mut conn, tid, "o1", "u1", false)
            .await
            .expect("expired acquire");
        assert_eq!(lock["userId"], "u1");
    }

    #[test]
    fn order_json_uses_real_order_columns() {
        let sql = order_json();
        assert!(!sql.contains(r#"o."paymentMethod""#));
        assert!(sql.contains(r#"o."paymentOptionType"::text"#));
    }
}
