//! Self-healing display-number minting (Boss 2026-12-29).
//!
//! Every human display number (ORD/POS/Ex/JE/EMP/CS/RTN/PO/GRN/
//! PINV...) is minted from a counter row. Minting counter+1 only
//! breaks forever when existing rows run ahead of the counter
//! (seed/import/legacy mirror): the insert collides on the
//! tenant-composite unique, the tx rolls back and un-burns the
//! increment, and every retry mints the SAME seq. The ORD heal
//! (2026-12-29) only covered `"Order"."displayId"`; staging then
//! collided on the legacy `orders_tenant_order_number_key`
//! unique, whose rows the mint never looked at, and every other
//! family (POS/Ex/JE/EMP/CS/RTN/PO/GRN) still minted counter+1.
//!
//! One helper for all families: seq = GREATEST(counter+1, max
//! existing seq for the prefix across every target relation + 1).
//! The counter-row upsert serializes concurrent mints (row lock
//! held to commit), so concurrent callers always get distinct
//! seqs even when the counter starts behind or absent.

use sqlx::PgConnection;
use uuid::Uuid;

/// One relation/column carrying minted values for a prefix,
/// e.g. `("Order", "displayId", "ORD-261229-")`. Identifiers and
/// prefixes are compile-time constants at every call site; the
/// helper asserts their shape before interpolating.
pub struct MintTarget {
    pub table: &'static str,
    pub column: &'static str,
    pub prefix: String,
}

impl MintTarget {
    pub fn new(table: &'static str, column: &'static str, prefix: String) -> Self {
        Self {
            table,
            column,
            prefix,
        }
    }
}

fn assert_ident(s: &str) {
    assert!(
        !s.is_empty() && s.chars().all(|c| c.is_ascii_alphanumeric() || c == '_'),
        "mint identifier must be [A-Za-z0-9_]: {s}"
    );
}

fn assert_prefix(s: &str) {
    assert!(
        !s.is_empty() && s.chars().all(|c| c.is_ascii_alphanumeric() || c == '-'),
        "mint prefix must be [A-Za-z0-9-]: {s}"
    );
}

/// Max existing seq across targets, as a SQL expression using
/// bind $1 for tenant and one bind per target prefix starting at
/// `first_prefix_bind`. Returns (expr, prefixes in bind order).
fn max_existing_expr(targets: &[MintTarget], first_prefix_bind: usize) -> (String, Vec<String>) {
    let mut parts = vec!["0".to_string()];
    let mut prefixes = Vec::new();
    for (i, t) in targets.iter().enumerate() {
        assert_ident(t.table);
        assert_ident(t.column);
        assert_prefix(&t.prefix);
        let bind = first_prefix_bind + i;
        parts.push(format!(
            // ::text on both sides: legacy mirrors may carry
            // tenant_id as text and the display column as
            // varchar; a bare uuid comparison would 42883
            // (operator does not exist) on such old DBs.
            "(SELECT COALESCE(MAX(substring(x.\"{col}\"::text from '([0-9]+)$')::bigint), 0) \
             FROM \"{tbl}\" x WHERE x.tenant_id::text = $1::text \
              AND x.\"{col}\"::text ~ ('^' || ${bind} || '[0-9]+$'))",
            col = t.column,
            tbl = t.table,
        ));
        prefixes.push(t.prefix.clone());
    }
    (format!("GREATEST({})", parts.join(", ")), prefixes)
}

/// Legacy `orders` mirror (order_number) exists only on old DBs;
/// when present its rows must count toward the mint or the insert
/// collides on `orders_tenant_order_number_key` even though
/// `"Order"` itself is behind. Probed per mint (cheap catalog
/// lookup, same tx) so fresh DBs never reference it.
async fn legacy_orders_target(
    conn: &mut PgConnection,
    prefix: &str,
) -> Result<Option<MintTarget>, sqlx::Error> {
    let present: bool = sqlx::query_scalar(
        "SELECT to_regclass('orders') IS NOT NULL AND ( \
           SELECT count(*) FROM pg_attribute \
           WHERE attrelid = to_regclass('orders') AND NOT attisdropped \
             AND attname IN ('tenant_id', 'order_number')) = 2",
    )
    .fetch_one(&mut *conn)
    .await?;
    Ok(present.then(|| MintTarget::new("orders", "order_number", prefix.to_string())))
}

/// Mint from `"OrderCounter"` (tenant_id, date, family, seq).
/// `legacy_orders_prefix`: pass the display prefix for families
/// whose values land in `"Order"` (ORD/POS/Ex) so the legacy
/// `orders.order_number` mirror is counted when it exists.
pub async fn mint_order_counter(
    conn: &mut PgConnection,
    tenant: Uuid,
    counter_date: &str,
    family: &str,
    targets: &[MintTarget],
    legacy_orders_prefix: Option<&str>,
) -> Result<i64, sqlx::Error> {
    let mut all: Vec<MintTarget> = targets
        .iter()
        .map(|t| MintTarget::new(t.table, t.column, t.prefix.clone()))
        .collect();
    if let Some(prefix) = legacy_orders_prefix
        && let Some(t) = legacy_orders_target(conn, prefix).await?
    {
        all.push(t);
    }
    // Binds: $1 tenant, $2 counter_date, $3 family, $4.. prefixes.
    let (max_expr, prefixes) = max_existing_expr(&all, 4);
    let sql = format!(
        "INSERT INTO \"OrderCounter\" (tenant_id, date, family, seq) \
         VALUES ($1::uuid, $2, $3, GREATEST(1, {max_expr} + 1)) \
         ON CONFLICT (tenant_id, date, family) \
         DO UPDATE SET seq = GREATEST(\"OrderCounter\".seq + 1, {max_expr} + 1) \
         RETURNING seq::bigint"
    );
    let mut q = sqlx::query_scalar(sqlx::AssertSqlSafe(sql))
        .bind(tenant)
        .bind(counter_date)
        .bind(family);
    for p in &prefixes {
        q = q.bind(p);
    }
    q.fetch_one(&mut *conn).await
}

/// Mint from a dedicated counter table without a family column
/// (`"ReturnCounter"`, `"PurchaseCounter"`: tenant_id, date, seq).
pub async fn mint_named_counter(
    conn: &mut PgConnection,
    tenant: Uuid,
    counter_table: &'static str,
    counter_date: &str,
    targets: &[MintTarget],
) -> Result<i64, sqlx::Error> {
    assert_ident(counter_table);
    // Binds: $1 tenant, $2 counter_date, $3.. prefixes.
    let (max_expr, prefixes) = max_existing_expr(targets, 3);
    let sql = format!(
        "INSERT INTO \"{counter_table}\" (tenant_id, date, seq) \
         VALUES ($1::uuid, $2, GREATEST(1, {max_expr} + 1)) \
         ON CONFLICT (tenant_id, date) \
         DO UPDATE SET seq = GREATEST(\"{counter_table}\".seq + 1, {max_expr} + 1) \
         RETURNING seq::bigint"
    );
    let mut q = sqlx::query_scalar(sqlx::AssertSqlSafe(sql))
        .bind(tenant)
        .bind(counter_date);
    for p in &prefixes {
        q = q.bind(p);
    }
    q.fetch_one(&mut *conn).await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn max_expr_binds_prefixes_after_fixed_binds() {
        let targets = vec![
            MintTarget::new("Order", "displayId", "ORD-261229-".into()),
            MintTarget::new("orders", "order_number", "ORD-261229-".into()),
        ];
        let (expr, prefixes) = max_existing_expr(&targets, 4);
        assert!(expr.contains("$4"), "{expr}");
        assert!(expr.contains("$5"), "{expr}");
        assert!(expr.contains("\"Order\""), "{expr}");
        assert!(expr.contains("\"orders\""), "{expr}");
        assert!(expr.contains("tenant_id::text = $1::text"), "{expr}");
        assert_eq!(prefixes.len(), 2);
    }

    #[test]
    #[should_panic(expected = "mint identifier")]
    fn rejects_unsafe_identifier() {
        let targets = vec![MintTarget::new("Order\"; DROP", "displayId", "ORD-".into())];
        let _ = max_existing_expr(&targets, 4);
    }
}

#[cfg(test)]
mod pg_tests {
    use super::*;
    use sqlx::Connection;

    /// Counter behind + legacy mirror ahead + 8 concurrent mints:
    /// every seq distinct and past the legacy max, inserts into
    /// both relations never collide.
    #[tokio::test]
    #[ignore = "needs throwaway Postgres (rust-ci service)"]
    #[allow(clippy::expect_used)]
    async fn pg_mint_counter_behind_legacy_concurrent() {
        let url = std::env::var("ECOMATE_MIGRATE_TEST_DATABASE_URL")
            .expect("ECOMATE_MIGRATE_TEST_DATABASE_URL must point at a throwaway Postgres");
        let schema = format!("mint_{}", uuid::Uuid::new_v4().simple());
        let mut conn = sqlx::PgConnection::connect(&url).await.expect("connect");
        for stmt in [
            format!("CREATE SCHEMA {schema}"),
            format!("SET search_path TO {schema}"),
            "CREATE TABLE \"OrderCounter\" (tenant_id uuid, date text, \
             family text, seq bigint, PRIMARY KEY (tenant_id, date, family))"
                .to_string(),
            "CREATE TABLE \"Order\" (tenant_id uuid, \"displayId\" text, \
             UNIQUE (tenant_id, \"displayId\"))"
                .to_string(),
            "CREATE TABLE orders (tenant_id uuid, order_number text, \
             UNIQUE (tenant_id, order_number))"
                .to_string(),
            "INSERT INTO \"Order\" VALUES \
             ('11111111-1111-1111-1111-111111111111','POS-261229-0003')"
                .to_string(),
            "INSERT INTO orders VALUES \
             ('11111111-1111-1111-1111-111111111111','POS-261229-0012')"
                .to_string(),
            "INSERT INTO \"OrderCounter\" VALUES \
             ('11111111-1111-1111-1111-111111111111','261229','POS',2)"
                .to_string(),
        ] {
            sqlx::query(sqlx::AssertSqlSafe(stmt))
                .execute(&mut conn)
                .await
                .expect("setup");
        }
        let tenant =
            uuid::Uuid::parse_str("11111111-1111-1111-1111-111111111111").expect("tenant uuid");
        let mut handles = Vec::new();
        for _ in 0..8 {
            let url = url.clone();
            let schema = schema.clone();
            handles.push(tokio::spawn(async move {
                let mut c = sqlx::PgConnection::connect(&url).await.expect("connect");
                sqlx::query(sqlx::AssertSqlSafe(format!("SET search_path TO {schema}")))
                    .execute(&mut c)
                    .await
                    .expect("search_path");
                let prefix = "POS-261229-".to_string();
                let seq = mint_order_counter(
                    &mut c,
                    tenant,
                    "261229",
                    "POS",
                    &[MintTarget::new("Order", "displayId", prefix.clone())],
                    Some(&prefix),
                )
                .await
                .expect("concurrent mint");
                let display = format!("{prefix}{seq:04}");
                sqlx::query("INSERT INTO \"Order\" VALUES ($1::uuid, $2)")
                    .bind(tenant)
                    .bind(&display)
                    .execute(&mut c)
                    .await
                    .expect("order insert");
                sqlx::query("INSERT INTO orders VALUES ($1::uuid, $2)")
                    .bind(tenant)
                    .bind(&display)
                    .execute(&mut c)
                    .await
                    .expect("legacy insert");
                seq
            }));
        }
        let mut seen = std::collections::HashSet::new();
        for h in handles {
            let seq = h.await.expect("join");
            assert!(seq > 12, "mint {seq} not past legacy max 12");
            assert!(seen.insert(seq), "duplicate seq {seq}");
        }
        sqlx::query(sqlx::AssertSqlSafe(format!("DROP SCHEMA {schema} CASCADE")))
            .execute(&mut conn)
            .await
            .expect("cleanup");
    }

    /// Old-DB drift shapes (2026-12-30 staging COD silent 500
    /// audit): counter seq INT4 (Prisma Int) must decode as i64
    /// via seq::bigint, and a legacy orders mirror with TEXT
    /// tenant_id + varchar order_number must still count
    /// toward the mint instead of 42883-ing the whole create.
    #[tokio::test]
    #[ignore = "needs throwaway Postgres (rust-ci service)"]
    #[allow(clippy::expect_used)]
    async fn pg_mint_counter_int4_seq_text_tenant_legacy() {
        let url = std::env::var("ECOMATE_MIGRATE_TEST_DATABASE_URL")
            .expect("ECOMATE_MIGRATE_TEST_DATABASE_URL must point at a throwaway Postgres");
        let schema = format!("mint_drift_{}", uuid::Uuid::new_v4().simple());
        let mut conn = sqlx::PgConnection::connect(&url).await.expect("connect");
        for stmt in [
            format!("CREATE SCHEMA {schema}"),
            format!("SET search_path TO {schema}"),
            "CREATE TABLE \"OrderCounter\" (tenant_id uuid, date text, \
             family text, seq integer, PRIMARY KEY (tenant_id, date, family))"
                .to_string(),
            "CREATE TABLE \"Order\" (tenant_id uuid, \"displayId\" text)"
                .to_string(),
            "CREATE TABLE orders (tenant_id text, order_number varchar(64))"
                .to_string(),
            "INSERT INTO orders VALUES \
             ('11111111-1111-1111-1111-111111111111','ORD-261230-0009')"
                .to_string(),
        ] {
            sqlx::query(sqlx::AssertSqlSafe(stmt))
                .execute(&mut conn)
                .await
                .expect("setup");
        }
        let tenant =
            uuid::Uuid::parse_str("11111111-1111-1111-1111-111111111111").expect("tenant uuid");
        let prefix = "ORD-261230-".to_string();
        // Insert path (new day, no counter row) past legacy max 9.
        let seq = mint_order_counter(
            &mut conn,
            tenant,
            "261230",
            "ORD",
            &[MintTarget::new("Order", "displayId", prefix.clone())],
            Some(&prefix),
        )
        .await
        .expect("drift-shape mint insert path");
        assert_eq!(seq, 10);
        // Update path on the INT4 counter row.
        let seq = mint_order_counter(
            &mut conn,
            tenant,
            "261230",
            "ORD",
            &[MintTarget::new("Order", "displayId", prefix.clone())],
            Some(&prefix),
        )
        .await
        .expect("drift-shape mint update path");
        assert_eq!(seq, 11);
        sqlx::query(sqlx::AssertSqlSafe(format!("DROP SCHEMA {schema} CASCADE")))
            .execute(&mut conn)
            .await
            .expect("cleanup");
    }
}
