//! Order-create SQL legs (Batch 2.5). Every query tenant-predicated,
//! parameterized; lock order per Node header: discount rules ->
//! coupon -> orderCounter -> order/items -> payment/usage ->
//! stock -> customer/address -> tracking. Evidence:
//! orders-create-drizzle.repository.ts + orders-pinned repo +
//! stock-write-drizzle.repository.ts (main 69d487c).

use std::collections::HashMap;

use ecomate_core::error::HttpError;
use sqlx::{PgConnection, Row};

pub(super) type R<T> = Result<T, HttpError>;

/// Every order-create internal error logs its cause first.
/// 2026-12-30 staging COD 500s (47-144ms) left NO detail line:
/// this helper discarded the error, and map_pg only logged
/// Database variants, so decode/type-drift errors (the whole
/// legacy-DB defect class) were invisible in Portainer.
pub(super) fn internal<E: std::fmt::Display>(e: E) -> HttpError {
    tracing::error!(error = %e, "orders.create internal error");
    HttpError::internal()
}

/// Map PG unique/FK violations to Node coded shapes (P2002/P2003).
pub(super) fn map_pg(e: sqlx::Error) -> HttpError {
    if let sqlx::Error::Database(db) = &e {
        // Constraint name is the root-cause evidence (2026-12-29
        // staging COD duplicate was undiagnosable from the toast
        // alone); log it, never leak it to the client.
        tracing::error!(
            code = db.code().as_deref().unwrap_or(""),
            constraint = db.constraint().unwrap_or(""),
            table = db.table().unwrap_or(""),
            error = %e,
            "orders.create db error"
        );
        match db.code().as_deref() {
            Some("23505") => return HttpError::coded_db("P2002", "Orders.create"),
            Some("23503") => return HttpError::coded_db("P2003", "Orders.create"),
            _ => {}
        }
    } else {
        // Non-Database sqlx errors (column decode type drift,
        // type not found, IO) previously vanished here.
        tracing::error!(error = %e, "orders.create db error (non-database)");
    }
    HttpError::internal()
}

/// Initial status (isInitial, sortOrder/id first).
pub(super) async fn initial_status(
    conn: &mut PgConnection,
    tid: &str,
) -> R<Option<(String, String)>> {
    let row = sqlx::query(
        "SELECT s.id, s.name FROM \"OrderStatus\" s WHERE s.tenant_id = $1::uuid \
         AND s.\"isInitial\" = true ORDER BY s.\"sortOrder\" ASC, s.id ASC LIMIT 1",
    )
    .bind(tid)
    .fetch_optional(&mut *conn)
    .await
    .map_err(internal)?;
    match row {
        Some(r) => Ok(Some((
            r.try_get("id").map_err(internal)?,
            r.try_get("name").map_err(internal)?,
        ))),
        None => Ok(None),
    }
}

/// SystemSetting key -> value for the given keys.
pub(super) async fn settings(
    conn: &mut PgConnection,
    tid: &str,
    keys: &[&str],
) -> R<HashMap<String, String>> {
    let keys: Vec<String> = keys.iter().map(|k| k.to_string()).collect();
    let rows = sqlx::query(
        "SELECT s.key, s.value FROM \"SystemSetting\" s \
         WHERE s.tenant_id = $1::uuid AND s.key = ANY($2::text[])",
    )
    .bind(tid)
    .bind(&keys)
    .fetch_all(&mut *conn)
    .await
    .map_err(internal)?;
    rows.iter()
        .map(|r| {
            Ok((
                r.try_get::<String, _>("key").map_err(internal)?,
                r.try_get::<String, _>("value").map_err(internal)?,
            ))
        })
        .collect()
}

/// Guest payment catalog: (options, gateways) raw rows.
pub(super) async fn guest_payment_catalog(
    conn: &mut PgConnection,
    tid: &str,
) -> R<(Vec<(String, bool)>, Vec<(String, bool, String, String)>)> {
    let opts = sqlx::query(
        "SELECT o.type::text AS type, o.enabled FROM \"PaymentOption\" o \
         WHERE o.tenant_id = $1::uuid ORDER BY o.id ASC",
    )
    .bind(tid)
    .fetch_all(&mut *conn)
    .await
    .map_err(internal)?;
    let gws = sqlx::query(
        "SELECT g.code, g.enabled, g.\"paymentOptionType\"::text AS pot, g.type::text AS gtype \
         FROM \"PaymentGateway\" g WHERE g.tenant_id = $1::uuid ORDER BY g.id ASC",
    )
    .bind(tid)
    .fetch_all(&mut *conn)
    .await
    .map_err(internal)?;
    Ok((
        opts.iter()
            .map(|r| {
                Ok((
                    r.try_get("type").map_err(internal)?,
                    r.try_get("enabled").map_err(internal)?,
                ))
            })
            .collect::<R<Vec<_>>>()?,
        gws.iter()
            .map(|r| {
                Ok((
                    r.try_get("code").map_err(internal)?,
                    r.try_get("enabled").map_err(internal)?,
                    r.try_get::<Option<String>, _>("pot")
                        .ok()
                        .flatten()
                        .unwrap_or_default(),
                    r.try_get::<Option<String>, _>("gtype")
                        .ok()
                        .flatten()
                        .unwrap_or_default(),
                ))
            })
            .collect::<R<Vec<_>>>()?,
    ))
}

/// Live order-blocked IP (blockType 'order', not whitelisted/expired).
pub(super) async fn blocked_ip(conn: &mut PgConnection, tid: &str, ip: &str) -> R<bool> {
    let n: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM \"BlockedIp\" b WHERE b.tenant_id = $1::uuid AND b.ip = $2 \
         AND b.\"isActive\" = true AND b.whitelisted = false AND b.\"blockType\" = 'order' \
         AND (b.\"expiresAt\" IS NULL OR b.\"expiresAt\" > now())",
    )
    .bind(tid)
    .bind(ip)
    .fetch_one(&mut *conn)
    .await
    .map_err(internal)?;
    Ok(n > 0)
}

/// Live blocked phone (normalized input).
pub(super) async fn blocked_phone(conn: &mut PgConnection, tid: &str, phone: &str) -> R<bool> {
    let n: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM \"BlockedPhone\" b WHERE b.tenant_id = $1::uuid AND b.phone = $2 \
         AND b.\"isActive\" = true AND b.whitelisted = false \
         AND (b.\"expiresAt\" IS NULL OR b.\"expiresAt\" > now())",
    )
    .bind(tid)
    .bind(phone)
    .fetch_one(&mut *conn)
    .await
    .map_err(internal)?;
    Ok(n > 0)
}

/// Suspended user by phone. NOTE: Node also exempts org members
/// (staff) — membership check remaining, documented.
pub(super) async fn suspended_phone(conn: &mut PgConnection, tid: &str, phone: &str) -> R<bool> {
    let n: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM \"User\" u WHERE u.tenant_id = $1::uuid \
         AND u.\"phoneNumber\" = $2 AND u.status::text = 'suspended'",
    )
    .bind(tid)
    .bind(phone)
    .fetch_one(&mut *conn)
    .await
    .map_err(internal)?;
    Ok(n > 0)
}

/// Resolve customer id via CustomerPhone link table.
/// Catalog product row (leg 2).
pub(super) struct ProductRow {
    pub id: String,
    pub base_price: String,
    pub sale_price: Option<String>,
    pub is_active: bool,
    pub availability_mode: String,
    pub name: String,
    pub stock: i64,
    pub reserved: i64,
    pub manage_stock: bool,
    pub customizations: Option<String>,
}

/// Products by ids.
pub(super) async fn products(
    conn: &mut PgConnection,
    tid: &str,
    ids: &[String],
    website_id: Option<uuid::Uuid>,
) -> R<Vec<ProductRow>> {
    if ids.is_empty() {
        return Ok(vec![]);
    }
    // Phase 4 checkout enforcement: with a website context, a
    // product hidden on that website is absent here (order
    // create then rejects it as not found — direct-API buy of
    // a hidden product is impossible), and simple-product
    // prices are the website override. Variant lines keep
    // variant prices (override table is product-level).
    // Dark (None): legacy SQL, no Phase 1 table referenced.
    let (sql, bind_website) = products_sql(website_id.is_some());
    let mut query = sqlx::query(sqlx::AssertSqlSafe(sql)).bind(tid).bind(ids);
    if bind_website {
        query = query.bind(website_id);
    }
    let rows = query.fetch_all(&mut *conn).await.map_err(internal)?;
    // try_get, never get: a legacy column type drift (INT4
    // stock on old DBs) must be a handled 500, not a panic
    // that kills the request task (2026-12-29 staging).
    rows.iter()
        .map(|r| {
            Ok(ProductRow {
                id: r.try_get("id").map_err(internal)?,
                base_price: r.try_get("bp").map_err(internal)?,
                sale_price: r.try_get("sp").ok().flatten(),
                is_active: r.try_get("isActive").map_err(internal)?,
                availability_mode: r.try_get("am").map_err(internal)?,
                name: r.try_get("name").map_err(internal)?,
                stock: r.try_get("stock").map_err(internal)?,
                reserved: r.try_get("reservedStock").map_err(internal)?,
                manage_stock: r.try_get("manageStock").unwrap_or(false),
                customizations: r.try_get("customizations").ok().flatten(),
            })
        })
        .collect()
}

/// Catalog variant row (leg 2).
pub(super) struct VariantRow {
    pub id: String,
    pub price: Option<String>,
    pub sale_price: Option<String>,
    pub is_active: bool,
    pub product_id: String,
    pub stock: i64,
    pub reserved: i64,
}

/// Variants by ids.
pub(super) async fn variants(
    conn: &mut PgConnection,
    tid: &str,
    ids: &[String],
) -> R<Vec<VariantRow>> {
    if ids.is_empty() {
        return Ok(vec![]);
    }
    let rows = sqlx::query(
        "SELECT v.id, v.price::text AS price, v.\"salePrice\"::text AS sp, \
         v.\"isActive\", v.\"productId\", v.stock::bigint AS stock, v.\"reservedStock\"::bigint AS \"reservedStock\" \
         FROM \"ProductVariant\" v WHERE v.tenant_id = $1::uuid AND v.id = ANY($2::text[])",
    )
    .bind(tid)
    .bind(ids)
    .fetch_all(&mut *conn)
    .await
    .map_err(internal)?;
    rows.iter()
        .map(|r| {
            Ok(VariantRow {
                id: r.try_get("id").map_err(internal)?,
                price: r.try_get("price").ok().flatten(),
                sale_price: r.try_get("sp").ok().flatten(),
                is_active: r.try_get("isActive").map_err(internal)?,
                product_id: r.try_get("productId").map_err(internal)?,
                stock: r.try_get("stock").map_err(internal)?,
                reserved: r.try_get("reservedStock").map_err(internal)?,
            })
        })
        .collect()
}

/// Combo + components (legs 3/23 share shape).
pub(super) struct ComboRow {
    pub id: String,
    pub base_price: String,
    pub sale_price: Option<String>,
    pub is_active: bool,
    pub name: String,
    pub components: Vec<ComboComponent>,
}

/// One combo component with product snapshot.
pub(super) struct ComboComponent {
    pub combo_item_id: String,
    pub product_id: String,
    pub variant_id: Option<String>,
    pub quantity: i64,
    pub product_type: Option<String>,
    pub availability_mode: Option<String>,
    pub product_name: Option<String>,
    pub stock: i64,
    pub reserved: i64,
    pub manage_stock: bool,
}

/// Combos by ids with components ordered createdAt/id.
pub(super) async fn combos(conn: &mut PgConnection, tid: &str, ids: &[String]) -> R<Vec<ComboRow>> {
    if ids.is_empty() {
        return Ok(vec![]);
    }
    let rows = sqlx::query(
        "SELECT c.id, c.\"basePrice\"::text AS bp, c.\"salePrice\"::text AS sp, \
         c.\"isActive\", c.name FROM \"Combo\" c \
         WHERE c.tenant_id = $1::uuid AND c.id = ANY($2::text[])",
    )
    .bind(tid)
    .bind(ids)
    .fetch_all(&mut *conn)
    .await
    .map_err(internal)?;
    let comps = sqlx::query(
        "SELECT ci.id, ci.\"comboId\", ci.\"productId\", ci.\"variantId\", ci.quantity::bigint AS quantity, \
         p.type AS pt, p.\"availabilityMode\"::text AS am, p.name AS pn, \
         p.stock::bigint AS stock, p.\"reservedStock\"::bigint AS \"reservedStock\", p.\"manageStock\" \
         FROM \"ComboItem\" ci LEFT JOIN \"Product\" p \
           ON p.id = ci.\"productId\" AND p.tenant_id = $1::uuid \
         WHERE ci.tenant_id = $1::uuid AND ci.\"comboId\" = ANY($2::text[]) \
         ORDER BY ci.\"createdAt\" ASC, ci.id ASC",
    )
    .bind(tid)
    .bind(ids)
    .fetch_all(&mut *conn)
    .await
    .map_err(internal)?;
    let mut out: Vec<ComboRow> = rows
        .iter()
        .map(|r| {
            Ok(ComboRow {
                id: r.try_get("id").map_err(internal)?,
                base_price: r.try_get("bp").map_err(internal)?,
                sale_price: r.try_get("sp").ok().flatten(),
                is_active: r.try_get("isActive").map_err(internal)?,
                name: r.try_get("name").map_err(internal)?,
                components: vec![],
            })
        })
        .collect::<R<Vec<_>>>()?;
    for r in &comps {
        let combo_id: String = r.try_get("comboId").map_err(internal)?;
        if let Some(c) = out.iter_mut().find(|c| c.id == combo_id) {
            c.components.push(ComboComponent {
                combo_item_id: r.try_get("id").map_err(internal)?,
                product_id: r.try_get("productId").map_err(internal)?,
                variant_id: r.try_get("variantId").ok().flatten(),
                quantity: r.try_get("quantity").map_err(internal)?,
                product_type: r.try_get("pt").ok().flatten(),
                availability_mode: r.try_get("am").ok().flatten(),
                product_name: r.try_get("pn").ok().flatten(),
                stock: r.try_get("stock").unwrap_or(0),
                reserved: r.try_get("reservedStock").unwrap_or(0),
                manage_stock: r.try_get("manageStock").unwrap_or(false),
            });
        }
    }
    Ok(out)
}

fn products_sql(website: bool) -> (String, bool) {
    if !website {
        return (
            "SELECT p.id, p.\"basePrice\"::text AS bp, p.\"salePrice\"::text AS sp, \
             p.\"isActive\", p.\"availabilityMode\"::text AS am, p.name, p.type, \
             p.stock::bigint AS stock, p.\"reservedStock\"::bigint AS \"reservedStock\", p.\"manageStock\", \
             p.customizations::text AS customizations \
             FROM \"Product\" p WHERE p.tenant_id = $1::uuid AND p.id = ANY($2::text[])"
                .to_string(),
            false,
        );
    }
    (
        "SELECT p.id, COALESCE(wo.price_override, p.\"basePrice\")::text AS bp, \
         (CASE WHEN wo.sale_price_override IS NOT NULL THEN wo.sale_price_override \
               WHEN wo.price_override IS NOT NULL THEN NULL \
               ELSE p.\"salePrice\" END)::text AS sp, \
         p.\"isActive\", p.\"availabilityMode\"::text AS am, p.name, p.type, \
         p.stock::bigint AS stock, p.\"reservedStock\"::bigint AS \"reservedStock\", p.\"manageStock\", \
         p.customizations::text AS customizations \
         FROM \"Product\" p \
         LEFT JOIN \"ProductWebsiteOverride\" wo \
           ON wo.tenant_id = p.tenant_id AND wo.website_id = $3::uuid \
          AND wo.product_id = p.id \
         WHERE p.tenant_id = $1::uuid AND p.id = ANY($2::text[]) \
           AND COALESCE(wo.hidden, false) = false"
            .to_string(),
        true,
    )
}

/// Coupon row locked FOR UPDATE (leg 10, tenant predicate).
/// `website_scope` selects the Phase 1 scope column; dark
/// path selects NULL and never references it (pre-DDL safe).
pub(super) async fn coupon_for_update(
    conn: &mut PgConnection,
    tid: &str,
    code: &str,
    website_scope: bool,
) -> R<Option<sqlx::postgres::PgRow>> {
    let scope_col = if website_scope {
        "c.website_id"
    } else {
        "NULL::uuid"
    };
    sqlx::query(sqlx::AssertSqlSafe(format!(
        "SELECT c.id, c.\"isActive\", c.type, c.value::text AS value, \
         c.\"minOrderValue\"::text AS \"minOrderValue\", \
         c.\"percentageCap\"::text AS \"percentageCap\", c.\"maxUses\", \
         c.\"usedCount\", c.\"maxUsesPerCustomer\", {scope_col} AS website_id, \
         (c.\"expiresAt\" IS NOT NULL AND now() > c.\"expiresAt\") AS expired, \
         (c.\"startsAt\" IS NOT NULL AND now() < c.\"startsAt\") AS not_started \
         FROM \"Coupon\" c WHERE c.tenant_id = $1::uuid AND c.code = $2 FOR UPDATE"
    )))
    .bind(tid)
    .bind(code)
    .fetch_optional(&mut *conn)
    .await
    .map_err(internal)
}

/// Mint counter seq (leg 16, rollback un-burns).
///
/// Self-healing via the shared mint helper: seeded/imported
/// orders ahead of the counter (or rows only in the legacy
/// `orders.order_number` mirror, whose unique
/// `orders_tenant_order_number_key` staging hit 2026-12-29)
/// must never make the mint collide and retry the same seq
/// forever.
pub(super) async fn mint_counter(conn: &mut PgConnection, tid: &str, date: &str) -> R<i64> {
    let tenant = uuid::Uuid::parse_str(tid).map_err(|_| HttpError::internal())?;
    let prefix = format!("ORD-{date}-");
    ecomate_db::mint::mint_order_counter(
        conn,
        tenant,
        date,
        "ORD",
        &[ecomate_db::mint::MintTarget::new(
            "Order",
            "displayId",
            prefix.clone(),
        )],
        Some(&prefix),
    )
    .await
    .map_err(map_pg)
}

#[cfg(test)]
mod pg_tests {
    #[tokio::test]
    #[ignore = "needs throwaway Postgres (rust-ci service)"]
    #[allow(clippy::expect_used)]
    async fn pg_order_create_counter_heal_and_concurrent_mint() {
        use sqlx::Connection;
        let url = std::env::var("ECOMATE_MIGRATE_TEST_DATABASE_URL")
            .expect("ECOMATE_MIGRATE_TEST_DATABASE_URL must point at a throwaway Postgres");
        let schema = format!("order_create_{}", uuid::Uuid::new_v4().simple());
        let mut conn = sqlx::PgConnection::connect(&url).await.expect("connect");
        // Old-DB shape: seeded orders ahead of a behind counter,
        // displayId unique tenant-composite. Real tables in a
        // scratch schema so concurrent connections share them.
        for stmt in [
            format!("CREATE SCHEMA {schema}"),
            format!("SET search_path TO {schema}"),
            "CREATE TABLE \"OrderCounter\" (tenant_id uuid, date text, \
             family text, seq bigint, PRIMARY KEY (tenant_id, date, family))"
                .to_string(),
            "CREATE TABLE \"Order\" (tenant_id uuid, id text, \
             \"displayId\" text, UNIQUE (tenant_id, \"displayId\"))"
                .to_string(),
            "INSERT INTO \"Order\" VALUES \
             ('11111111-1111-1111-1111-111111111111','o1','ORD-261229-0001'),\
             ('11111111-1111-1111-1111-111111111111','o2','ORD-261229-0007'),\
             ('22222222-2222-2222-2222-222222222222','o3','ORD-261229-0001')"
                .to_string(),
            // Counter behind existing orders (seq 2 < max 7).
            "INSERT INTO \"OrderCounter\" VALUES \
             ('11111111-1111-1111-1111-111111111111','261229','ORD',2)"
                .to_string(),
            // Legacy mirror ahead of BOTH (max 12): rows deleted
            // from "Order" still occupy order_number uniques.
            "CREATE TABLE orders (tenant_id uuid, order_number text, \
             UNIQUE (tenant_id, order_number))"
                .to_string(),
            "INSERT INTO orders VALUES \
             ('11111111-1111-1111-1111-111111111111','ORD-261229-0012'),\
             ('22222222-2222-2222-2222-222222222222','ORD-261229-0009')"
                .to_string(),
        ] {
            sqlx::query(sqlx::AssertSqlSafe(stmt))
                .execute(&mut conn)
                .await
                .expect("setup");
        }
        let tid = "11111111-1111-1111-1111-111111111111";
        // Heal: next mint jumps past legacy max (12), not 3 or 8.
        let seq = super::mint_counter(&mut conn, tid, "261229")
            .await
            .expect("healed mint");
        assert_eq!(seq, 13);
        // Concurrent mints + order inserts on separate
        // connections: all distinct, none collides.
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
                let s = super::mint_counter(&mut c, tid, "261229")
                    .await
                    .expect("concurrent mint");
                sqlx::query("INSERT INTO \"Order\" VALUES ($1::uuid, $2, $3)")
                    .bind(tid)
                    .bind(format!("o{s}"))
                    .bind(format!("ORD-261229-{s:04}"))
                    .execute(&mut c)
                    .await
                    .expect("order insert with minted displayId");
                s
            }));
        }
        let mut seen = std::collections::HashSet::from([seq]);
        for h in handles {
            let s = h.await.expect("join");
            assert!(seen.insert(s), "duplicate seq {s}");
        }
        // Other tenant mints past ITS legacy max (9), independent.
        let seq2 = super::mint_counter(&mut conn, "22222222-2222-2222-2222-222222222222", "261229")
            .await
            .expect("tenant2 mint");
        assert_eq!(seq2, 10);
        sqlx::query(sqlx::AssertSqlSafe(format!("DROP SCHEMA {schema} CASCADE")))
            .execute(&mut conn)
            .await
            .expect("cleanup");
    }

    /// Old-DB shape (2026-12-29 staging panic): Prisma Int
    /// columns are INT4, code decodes i64. Without ::bigint
    /// casts sqlx Row::get panicked at create_repo stock.
    #[tokio::test]
    #[ignore = "needs throwaway Postgres (rust-ci service)"]
    #[allow(clippy::expect_used)]
    async fn pg_order_create_stock_int4_old_shape() {
        use sqlx::Connection;
        let url = std::env::var("ECOMATE_MIGRATE_TEST_DATABASE_URL")
            .expect("ECOMATE_MIGRATE_TEST_DATABASE_URL must point at a throwaway Postgres");
        let schema = format!("order_stock_{}", uuid::Uuid::new_v4().simple());
        let mut conn = sqlx::PgConnection::connect(&url).await.expect("connect");
        for stmt in [
            format!("CREATE SCHEMA {schema}"),
            format!("SET search_path TO {schema}"),
            "CREATE TABLE \"Product\" (tenant_id uuid, id text, \
             \"basePrice\" numeric, \"salePrice\" numeric, \"isActive\" boolean, \
             \"availabilityMode\" text, name text, type text, \
             stock integer, \"reservedStock\" integer, \
             \"manageStock\" boolean, customizations jsonb)"
                .to_string(),
            "CREATE TABLE \"ProductVariant\" (tenant_id uuid, id text, \
             price numeric, \"salePrice\" numeric, \"isActive\" boolean, \
             \"productId\" text, stock integer, \"reservedStock\" integer)"
                .to_string(),
            "CREATE TABLE \"Combo\" (tenant_id uuid, id text, \
             \"basePrice\" numeric, \"salePrice\" numeric, \
             \"isActive\" boolean, name text)"
                .to_string(),
            "CREATE TABLE \"ComboItem\" (tenant_id uuid, id text, \
             \"comboId\" text, \"productId\" text, \"variantId\" text, \
             quantity integer, \"createdAt\" timestamptz DEFAULT now())"
                .to_string(),
            "INSERT INTO \"Product\" VALUES \
             ('11111111-1111-1111-1111-111111111111','p1',100,NULL,true,\
             'MANAGED_STOCK','P','simple',7,2,true,NULL)"
                .to_string(),
            "INSERT INTO \"ProductVariant\" VALUES \
             ('11111111-1111-1111-1111-111111111111','v1',100,NULL,true,'p1',5,1)"
                .to_string(),
            "INSERT INTO \"Combo\" VALUES \
             ('11111111-1111-1111-1111-111111111111','c1',100,NULL,true,'C')"
                .to_string(),
            "INSERT INTO \"ComboItem\" (tenant_id,id,\"comboId\",\"productId\",quantity) \
             VALUES ('11111111-1111-1111-1111-111111111111','ci1','c1','p1',3)"
                .to_string(),
        ] {
            sqlx::query(sqlx::AssertSqlSafe(stmt))
                .execute(&mut conn)
                .await
                .expect("setup");
        }
        let tid = "11111111-1111-1111-1111-111111111111";
        let products = super::products(&mut conn, tid, &["p1".to_string()], None)
            .await
            .expect("products INT4 stock");
        assert_eq!((products[0].stock, products[0].reserved), (7, 2));
        let variants = super::variants(&mut conn, tid, &["v1".to_string()])
            .await
            .expect("variants INT4 stock");
        assert_eq!((variants[0].stock, variants[0].reserved), (5, 1));
        let combos = super::combos(&mut conn, tid, &["c1".to_string()])
            .await
            .expect("combos INT4 quantity/stock");
        assert_eq!(combos[0].components[0].quantity, 3);
        assert_eq!(
            (
                combos[0].components[0].stock,
                combos[0].components[0].reserved
            ),
            (7, 2)
        );
        sqlx::query(sqlx::AssertSqlSafe(format!("DROP SCHEMA {schema} CASCADE")))
            .execute(&mut conn)
            .await
            .expect("cleanup");
    }
}
