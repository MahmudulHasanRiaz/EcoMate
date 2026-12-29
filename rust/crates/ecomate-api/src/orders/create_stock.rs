//! Order-create leg 23 managed-stock reserve: product then variant
//! rows FOR UPDATE in sorted order (Node lock order), atomic
//! conditional reservedStock increment (the DB decides: only when
//! stock - reservedStock >= qty, so concurrent checkouts for the
//! last unit cannot oversell), InventoryLog 'reserve',
//! ManagedStockLedger RESERVE. The earlier availability guard runs
//! on an unlocked snapshot and is only a fast-path message; this
//! conditional UPDATE is the final word, and zero rows affected
//! returns the same clear 400 the guard would have produced.

use ecomate_core::error::HttpError;
use ecomate_domain::orders::managed_availability_error;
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
        "SELECT COALESCE(p.name, '') AS name, p.stock::bigint AS stock, \
         p.\"reservedStock\"::bigint AS \"reservedStock\" FROM \"Product\" p \
         WHERE p.tenant_id = $1::uuid AND p.id = $2 FOR UPDATE",
    )
    .bind(tid)
    .bind(product_id)
    .fetch_optional(&mut *conn)
    .await
    .map_err(repo::internal)?;
    let Some(prow) = prow else { return Ok(()) };
    let name: String = prow.try_get("name").map_err(repo::internal)?;
    let (stock, reserved) = if let Some(vid) = variant_id {
        let vrow = sqlx::query(
            "SELECT v.stock::bigint AS stock, v.\"reservedStock\"::bigint AS \"reservedStock\" FROM \"ProductVariant\" v \
             WHERE v.tenant_id = $1::uuid AND v.id = $2 FOR UPDATE",
        )
        .bind(tid)
        .bind(vid)
        .fetch_optional(&mut *conn)
        .await
        .map_err(repo::internal)?;
        let row = vrow.as_ref().unwrap_or(&prow);
        (
            row.try_get::<i64, _>("stock").map_err(repo::internal)?,
            row.try_get::<i64, _>("reservedStock")
                .map_err(repo::internal)?,
        )
    } else {
        (
            prow.try_get::<i64, _>("stock").map_err(repo::internal)?,
            prow.try_get::<i64, _>("reservedStock")
                .map_err(repo::internal)?,
        )
    };
    let updated = if let Some(vid) = variant_id {
        sqlx::query(
            "UPDATE \"ProductVariant\" v SET \"reservedStock\" = v.\"reservedStock\" + $3, \
             \"updatedAt\" = clock_timestamp() WHERE v.tenant_id = $1::uuid AND v.id = $2 \
             AND v.stock - v.\"reservedStock\" >= $3",
        )
        .bind(tid)
        .bind(vid)
        .bind(qty)
        .execute(&mut *conn)
        .await
        .map_err(repo::internal)?
    } else {
        sqlx::query(
            "UPDATE \"Product\" p SET \"reservedStock\" = p.\"reservedStock\" + $3, \
             \"updatedAt\" = clock_timestamp() WHERE p.tenant_id = $1::uuid AND p.id = $2 \
             AND p.stock - p.\"reservedStock\" >= $3",
        )
        .bind(tid)
        .bind(product_id)
        .bind(qty)
        .execute(&mut *conn)
        .await
        .map_err(repo::internal)?
    };
    if updated.rows_affected() == 0 {
        // Lost the race for the last unit (or the variant row is
        // gone): no reserve, no log/ledger rows, and the caller's
        // order transaction rolls back any earlier items.
        let message =
            managed_availability_error(&name, Some("MANAGED_STOCK"), stock, reserved, qty)
                .unwrap_or_else(|| {
                    format!("Product \"{name}\" is out of stock and cannot be ordered")
                });
        return Err(HttpError::bad_request(message));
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

#[cfg(test)]
mod tests {
    use super::*;
    use sqlx::Connection;
    use std::sync::Arc;
    use tokio::sync::Barrier;

    const TID: &str = "11111111-1111-1111-1111-111111111111";

    #[allow(clippy::expect_used)]
    async fn setup(url: &str, schema: &str) -> sqlx::PgConnection {
        let mut conn = sqlx::PgConnection::connect(url).await.expect("connect");
        for stmt in [
            format!("CREATE SCHEMA {schema}"),
            format!("SET search_path TO {schema}"),
            "CREATE TYPE \"MovementDirection\" AS ENUM ('IN','OUT')".to_string(),
            "CREATE TYPE \"ManagedStockMovementType\" AS ENUM ('RESERVE','RELEASE')".to_string(),
            "CREATE TYPE \"ReferenceEntity\" AS ENUM ('ORDER')".to_string(),
            "CREATE TABLE \"Product\" (tenant_id uuid, id text, name text, \
             stock integer, \"reservedStock\" integer, \"updatedAt\" timestamptz)"
                .to_string(),
            "CREATE TABLE \"ProductVariant\" (tenant_id uuid, id text, \
             \"productId\" text, stock integer, \"reservedStock\" integer, \
             \"updatedAt\" timestamptz)"
                .to_string(),
            "CREATE TABLE \"InventoryLog\" (tenant_id uuid, id text, \
             \"productId\" text, \"variantId\" text, quantity bigint, \
             type text, reason text, \"performedBy\" text)"
                .to_string(),
            "CREATE TABLE \"ManagedStockLedger\" (tenant_id uuid, id text, \
             \"productId\" text, \"variantId\" text, \"comboId\" text, \
             quantity bigint, direction \"MovementDirection\", \
             type \"ManagedStockMovementType\", \"stockBefore\" bigint, \
             \"stockAfter\" bigint, \"reservedBefore\" bigint, \
             \"reservedAfter\" bigint, \"referenceType\" \"ReferenceEntity\", \
             \"referenceId\" text, \"performedById\" text, note text)"
                .to_string(),
            format!(
                "INSERT INTO \"Product\" VALUES ('{TID}','p1','Last unit',1,0,now()), \
                 ('{TID}','p2','Plenty',5,0,now()), \
                 ('{TID}','p3','Gone',1,1,now()), \
                 ('{TID}','pv','Variant parent',0,0,now())"
            ),
            format!("INSERT INTO \"ProductVariant\" VALUES ('{TID}','v1','pv',1,0,now())"),
        ] {
            sqlx::query(sqlx::AssertSqlSafe(stmt))
                .execute(&mut conn)
                .await
                .expect("setup");
        }
        conn
    }

    #[allow(clippy::expect_used)]
    async fn race(url: &str, schema: &str, product: &str, variant: Option<&str>) -> Vec<String> {
        let barrier = Arc::new(Barrier::new(20));
        let mut handles = Vec::new();
        for i in 0..20 {
            let (url, schema, product) = (url.to_string(), schema.to_string(), product.to_string());
            let variant = variant.map(str::to_string);
            let barrier = Arc::clone(&barrier);
            handles.push(tokio::spawn(async move {
                let mut conn = sqlx::PgConnection::connect(&url).await.expect("connect");
                sqlx::query(sqlx::AssertSqlSafe(format!("SET search_path TO {schema}")))
                    .execute(&mut conn)
                    .await
                    .expect("search_path");
                sqlx::query("BEGIN")
                    .execute(&mut conn)
                    .await
                    .expect("begin");
                barrier.wait().await;
                let result = reserve_managed(
                    &mut conn,
                    TID,
                    &product,
                    variant.as_deref(),
                    1,
                    &format!("ORD-{i}"),
                    &format!("order-{i}"),
                )
                .await;
                match result {
                    Ok(()) => {
                        sqlx::query("COMMIT")
                            .execute(&mut conn)
                            .await
                            .expect("commit");
                        "ok".to_string()
                    }
                    Err(e) => {
                        sqlx::query("ROLLBACK")
                            .execute(&mut conn)
                            .await
                            .expect("rollback");
                        format!("{}:{}", e.status, e.message)
                    }
                }
            }));
        }
        let mut outcomes = Vec::new();
        for h in handles {
            outcomes.push(h.await.expect("join"));
        }
        outcomes
    }

    /// Oversell race (production census 2026-12-30): stock 1, 20
    /// concurrent order-create reserves. Exactly one may succeed;
    /// the other 19 get a clear 400, reservedStock ends at 1, and a
    /// multi-item order whose second item cannot reserve leaves no
    /// partial reserve behind (transaction rollback).
    #[tokio::test]
    #[ignore = "needs throwaway Postgres (rust-ci service)"]
    #[allow(clippy::expect_used)]
    async fn pg_oversell_atomic_reserve_concurrent() {
        let url = std::env::var("ECOMATE_MIGRATE_TEST_DATABASE_URL")
            .expect("ECOMATE_MIGRATE_TEST_DATABASE_URL must point at a throwaway Postgres");
        let schema = format!("oversell_{}", uuid::Uuid::new_v4().simple());
        let mut conn = setup(&url, &schema).await;

        let outcomes = race(&url, &schema, "p1", None).await;
        let ok = outcomes.iter().filter(|o| *o == "ok").count();
        assert_eq!(
            ok, 1,
            "oversell: {ok}/20 concurrent reserves succeeded for stock 1; outcomes: {outcomes:?}"
        );
        assert!(
            outcomes
                .iter()
                .filter(|o| *o != "ok")
                .all(|o| o.starts_with("400:")),
            "losers must get a clear 400, got: {outcomes:?}"
        );
        let reserved: i64 =
            sqlx::query_scalar("SELECT \"reservedStock\"::bigint FROM \"Product\" WHERE id = 'p1'")
                .fetch_one(&mut conn)
                .await
                .expect("reserved p1");
        assert_eq!(reserved, 1, "reservedStock must end at stock, not above");
        let ledger: i64 = sqlx::query_scalar(
            "SELECT count(*) FROM \"ManagedStockLedger\" WHERE \"productId\" = 'p1'",
        )
        .fetch_one(&mut conn)
        .await
        .expect("ledger p1");
        assert_eq!(ledger, 1, "exactly one RESERVE ledger row");

        let outcomes = race(&url, &schema, "pv", Some("v1")).await;
        let ok = outcomes.iter().filter(|o| *o == "ok").count();
        assert_eq!(
            ok, 1,
            "variant oversell: {ok}/20 concurrent reserves succeeded for variant stock 1; outcomes: {outcomes:?}"
        );
        let reserved: i64 = sqlx::query_scalar(
            "SELECT \"reservedStock\"::bigint FROM \"ProductVariant\" WHERE id = 'v1'",
        )
        .fetch_one(&mut conn)
        .await
        .expect("reserved v1");
        assert_eq!(reserved, 1, "variant reservedStock must end at stock");

        // Multi-item: first item reserves, second cannot. The order
        // transaction must roll back with no partial reserve left.
        sqlx::query("BEGIN")
            .execute(&mut conn)
            .await
            .expect("begin multi");
        reserve_managed(&mut conn, TID, "p2", None, 2, "ORD-MULTI", "order-multi")
            .await
            .expect("first item reserve");
        let second =
            reserve_managed(&mut conn, TID, "p3", None, 1, "ORD-MULTI", "order-multi").await;
        assert!(
            matches!(&second, Err(e) if e.status == 400),
            "second item (available 0) must fail with 400, got: {second:?}"
        );
        sqlx::query("ROLLBACK")
            .execute(&mut conn)
            .await
            .expect("rollback multi");
        let reserved: i64 =
            sqlx::query_scalar("SELECT \"reservedStock\"::bigint FROM \"Product\" WHERE id = 'p2'")
                .fetch_one(&mut conn)
                .await
                .expect("reserved p2");
        assert_eq!(reserved, 0, "no partial reserve may survive rollback");
        let ledger: i64 = sqlx::query_scalar(
            "SELECT count(*) FROM \"ManagedStockLedger\" WHERE \"referenceId\" = 'order-multi'",
        )
        .fetch_one(&mut conn)
        .await
        .expect("ledger multi");
        assert_eq!(ledger, 0, "no ledger row may survive rollback");

        sqlx::query(sqlx::AssertSqlSafe(format!("DROP SCHEMA {schema} CASCADE")))
            .execute(&mut conn)
            .await
            .expect("cleanup");
    }
}
