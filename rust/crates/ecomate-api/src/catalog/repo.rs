//! Catalog SQL only (PLAN §2): parameterized, tenant-scoped by RLS
//! GUC set in `with_tenant` plus explicit `tenant_id` predicates
//! mirroring Node repositories. Tables: "Product", "ProductVariant",
//! "Category", "Brand", "Tag", "Attribute", "AttributeValue",
//! "SizeChart", "Combo" (column shapes from Node drizzle repos,
//! main `69d487c`).

use rust_decimal::Decimal;
use serde_json::Value;
use sqlx::PgConnection;
use uuid::Uuid;

use super::dto::{ApiError, ProductListQuery};
use ecomate_core::error::HttpError;

pub(super) fn db_err_pub(e: sqlx::Error) -> ApiError {
    if let sqlx::Error::Database(db) = &e
        && db.code().as_deref() == Some("23505")
    {
        return ApiError::slug_exists();
    }
    tracing::error!(error = %e, "catalog query failed");
    ApiError(HttpError::internal())
}

const PRODUCT_JSON: &str = r#"to_jsonb(p) || jsonb_build_object(
    'variants', COALESCE((SELECT jsonb_agg(row_to_json(v) ORDER BY v."sortOrder")
        FROM "ProductVariant" v
        WHERE v."productId" = p.id AND v.tenant_id = p.tenant_id), '[]'::jsonb))"#;

/// Product list SQL. $4 categoryId binds as text: tenant ids are
/// text columns, and `text = uuid` has no operator in Postgres.
fn list_products_sql(order_col: &str, dir: &str) -> String {
    format!(
        r#"SELECT {PRODUCT_JSON} AS j, count(*) OVER () AS total
           FROM "Product" p
           WHERE p.tenant_id = $1::uuid
             AND ($2::text IS NULL OR p.name ILIKE '%' || $2 || '%'
                  OR p.slug ILIKE '%' || $2 || '%' OR p.sku ILIKE '%' || $2 || '%')
             AND ($3::text IS NULL OR p.type = $3)
             AND ($4::text IS NULL OR p."categoryId" = $4)
             AND ($5::numeric IS NULL OR p."effectivePrice" >= $5)
             AND ($6::numeric IS NULL OR p."effectivePrice" <= $6)
             AND ($7::bool IS NULL OR p."isActive" = $7)
             AND ($8::bool IS NULL OR p."isFeatured" = $8)
             AND ($9::text IS NULL OR p.status = $9)
             AND ($10::text[] IS NULL OR p.id::text = ANY($10))
             AND ($11::text IS NULL OR EXISTS (SELECT 1 FROM "Brand" b
                    WHERE b.id = p."brandId" AND b.tenant_id = p.tenant_id
                      AND b.slug = $11))
             AND ($12::bool IS NULL OR (p.stock > COALESCE(p."reservedStock",0)) = $12)
           ORDER BY {order_col} {dir}, p.id
           LIMIT $13 OFFSET $14"#
    )
}

#[cfg(test)]
mod tests {
    use super::{
        SimpleTable, delete_product_sql, delete_simple_sql, get_simple_sql, list_products_sql,
        product_by_id_sql, sku_available_sql,
    };

    #[test]
    fn category_filter_binds_text_not_uuid() {
        let sql = list_products_sql("p.\"createdAt\"", "DESC");
        assert!(sql.contains(r#"($4::text IS NULL OR p."categoryId" = $4)"#));
        assert!(!sql.contains("$4::uuid"));
    }

    /// DDL (Node gate-a/category/brand/pilot schemas): every tenant
    /// entity id is text, tenant_id alone is uuid. A uuid bind or
    /// ::uuid cast against id makes Postgres reject text = uuid.
    #[test]
    fn id_lookups_bind_text_not_uuid() {
        let by_id = product_by_id_sql();
        assert!(by_id.contains("p.id = $2::text"), "{by_id}");
        let sku = sku_available_sql();
        assert!(sku.contains("($3::text IS NULL OR id <> $3)"), "{sku}");
        assert!(sku.contains("($3::text IS NULL OR p.id <> $3)"), "{sku}");
        for table in [
            SimpleTable::Category,
            SimpleTable::Brand,
            SimpleTable::Tag,
            SimpleTable::SizeChart,
            SimpleTable::Combo,
        ] {
            let get = get_simple_sql(table);
            assert!(get.contains("t.id = $2::text"), "{get}");
            let del = delete_simple_sql(table);
            assert!(del.contains("id = $2::text"), "{del}");
        }
        assert!(delete_product_sql().contains("id = $2::text"));
        for sql in [by_id, sku.to_string()] {
            assert!(
                !sql.contains("$2::uuid") && !sql.contains("$3::uuid"),
                "{sql}"
            );
        }
    }
}

/// Product list + total. Filters mirror Node findAll plan; cursor /
/// keyset path and derivative enrichment remain (see mod.rs table).
pub async fn list_products(
    conn: &mut PgConnection,
    tenant_id: Uuid,
    q: &ProductListQuery,
    page: i64,
    per_page: i64,
    sort: Option<&str>,
    ascending: bool,
) -> Result<(Vec<Value>, i64), ApiError> {
    let order_col = match sort {
        Some("basePrice") | Some("price") => "p.\"effectivePrice\"",
        Some("name") => "p.name",
        // popularity: Node orderBy key; column unknown, createdAt fallback
        _ => "p.\"createdAt\"",
    };
    let dir = if ascending { "ASC" } else { "DESC" };
    let ids: Option<Vec<String>> = q.ids.as_ref().map(|s| {
        s.split(',')
            .filter(|x| !x.is_empty())
            .take(200)
            .map(str::to_string)
            .collect()
    });
    let sql = list_products_sql(order_col, dir);
    let rows: Vec<(Value, i64)> = sqlx::query_as(sqlx::AssertSqlSafe(sql.as_str()))
        .bind(tenant_id)
        .bind(q.search.as_deref())
        .bind(q.r#type.as_deref())
        // "categoryId" is text (all tenant ids are text); a uuid
        // bind makes Postgres reject text = uuid at parse time,
        // 500ing the whole list even with no category filter.
        .bind(q.category_id.as_deref())
        .bind(q.min_price.and_then(|v| Decimal::try_from(v).ok()))
        .bind(q.max_price.and_then(|v| Decimal::try_from(v).ok()))
        .bind(q.is_active.as_deref().map(|s| s == "true"))
        .bind(q.is_featured.as_deref().map(|s| s == "true"))
        .bind(q.status.as_deref())
        .bind(ids.as_deref())
        .bind(q.brand_slug.as_deref())
        .bind(q.has_stock.as_deref().map(|s| s == "true"))
        .bind(per_page)
        .bind((page - 1) * per_page)
        .fetch_all(conn)
        .await
        .map_err(db_err_pub)?;
    let total = rows.first().map(|r| r.1).unwrap_or(0);
    Ok((rows.into_iter().map(|r| r.0).collect(), total))
}

/// Product-by-id SQL. "Product".id is text (DDL), so $2 binds text;
/// a uuid bind has no text = uuid operator and 500s the lookup.
fn product_by_id_sql() -> String {
    format!(
        r#"SELECT {PRODUCT_JSON} FROM "Product" p WHERE p.tenant_id = $1::uuid AND p.id = $2::text"#
    )
}

/// One product by id (any status; Node findOne).
pub async fn product_by_id(
    conn: &mut PgConnection,
    tenant_id: Uuid,
    id: &str,
) -> Result<Option<Value>, ApiError> {
    let sql = product_by_id_sql();
    sqlx::query_scalar(sqlx::AssertSqlSafe(sql.as_str()))
        .bind(tenant_id)
        .bind(id)
        .fetch_optional(conn)
        .await
        .map_err(db_err_pub)
}

/// One product by slug; public callers see ACTIVE only (Node F16).
pub async fn product_by_slug(
    conn: &mut PgConnection,
    tenant_id: Uuid,
    slug: &str,
    staff: bool,
) -> Result<Option<Value>, ApiError> {
    let sql = format!(
        r#"SELECT {PRODUCT_JSON} FROM "Product" p
           WHERE p.tenant_id = $1::uuid AND p.slug = $2
             AND ($3 OR (p."isActive" = true AND p.status = 'active'))"#
    );
    sqlx::query_scalar(sqlx::AssertSqlSafe(sql.as_str()))
        .bind(tenant_id)
        .bind(slug)
        .bind(staff)
        .fetch_optional(conn)
        .await
        .map_err(db_err_pub)
}

/// Slug availability across tenant products.
pub async fn slug_available(
    conn: &mut PgConnection,
    tenant_id: Uuid,
    slug: &str,
) -> Result<bool, ApiError> {
    let exists: bool = sqlx::query_scalar(
        r#"SELECT EXISTS(SELECT 1 FROM "Product" WHERE tenant_id = $1::uuid AND slug = $2)"#,
    )
    .bind(tenant_id)
    .bind(slug)
    .fetch_one(conn)
    .await
    .map_err(db_err_pub)?;
    Ok(!exists)
}

/// Check-SKU SQL. Exclude id compares against text "Product".id,
/// so $3 is text, never ::uuid.
fn sku_available_sql() -> &'static str {
    r#"SELECT EXISTS(SELECT 1 FROM "Product"
            WHERE tenant_id = $1::uuid AND sku = $2 AND ($3::text IS NULL OR id <> $3))
         OR EXISTS(SELECT 1 FROM "ProductVariant" v JOIN "Product" p ON p.id = v."productId"
            WHERE v.tenant_id = $1::uuid AND v.sku = $2 AND ($3::text IS NULL OR p.id <> $3))"#
}

/// SKU availability across product + variant SKUs, optional exclude.
pub async fn sku_available(
    conn: &mut PgConnection,
    tenant_id: Uuid,
    sku: &str,
    exclude_id: Option<&str>,
) -> Result<bool, ApiError> {
    let exists: bool = sqlx::query_scalar(sku_available_sql())
        .bind(tenant_id)
        .bind(sku)
        .bind(exclude_id)
        .fetch_one(conn)
        .await
        .map_err(db_err_pub)?;
    Ok(!exists)
}

/// Insert product row; returns created JSON. Effective price computed
/// by caller (domain rule) and persisted (Node invariant).
pub async fn insert_product(
    conn: &mut PgConnection,
    tenant_id: Uuid,
    body: &Value,
    effective: Decimal,
) -> Result<Value, ApiError> {
    let dec = |k: &str| {
        body.get(k)
            .and_then(|v| v.as_f64())
            .and_then(|v| Decimal::try_from(v).ok())
    };
    let row: Value = sqlx::query_scalar(
        r#"INSERT INTO "Product" (id, tenant_id, name, slug, type, description,
               "shortDesc", "basePrice", "salePrice", "effectivePrice", sku,
               stock, "availabilityMode", "standardCost", "categoryId", "brandId",
               tags, images, "isFeatured", "isActive", status, "createdAt", "updatedAt")
           VALUES (gen_random_uuid(), $1::uuid, $2, $3, COALESCE($4,'simple'), $5, $6,
               $7, $8, $9, $10, COALESCE($11,0), COALESCE($12,'MANAGED_STOCK')::"AvailabilityMode",
               $13, $14, $15, $16, $17, COALESCE($18,false), COALESCE($19,true),
               'active', now(), now())
           RETURNING row_to_json("Product")"#,
    )
    .bind(tenant_id)
    .bind(body["name"].as_str().unwrap_or_default())
    .bind(body["slug"].as_str().unwrap_or_default())
    .bind(body.get("type").and_then(Value::as_str))
    .bind(body.get("description").and_then(Value::as_str))
    .bind(body.get("shortDesc").and_then(Value::as_str))
    .bind(dec("basePrice"))
    .bind(dec("salePrice"))
    .bind(effective)
    .bind(body.get("sku").and_then(Value::as_str))
    .bind(body.get("managedStockQuantity").and_then(Value::as_i64))
    .bind(body.get("availabilityMode").and_then(Value::as_str))
    .bind(dec("standardCost"))
    .bind(
        body.get("categoryId")
            .and_then(Value::as_str)
            .and_then(|s| s.parse::<Uuid>().ok()),
    )
    .bind(
        body.get("brandId")
            .and_then(Value::as_str)
            .and_then(|s| s.parse::<Uuid>().ok()),
    )
    .bind(body.get("tags").cloned().unwrap_or(Value::Array(vec![])))
    .bind(body.get("images").cloned().unwrap_or(Value::Array(vec![])))
    .bind(body.get("isFeatured").and_then(Value::as_bool))
    .bind(body.get("isActive").and_then(Value::as_bool))
    .fetch_one(conn)
    .await
    .map_err(db_err_pub)?;
    Ok(row)
}

fn delete_product_sql() -> &'static str {
    r#"DELETE FROM "Product" WHERE tenant_id = $1::uuid AND id = $2::text"#
}

/// Delete product; false when absent (Node: 'Product deleted').
/// id is text (DDL), bound as text like product_by_id.
pub async fn delete_product(
    conn: &mut PgConnection,
    tenant_id: Uuid,
    id: &str,
) -> Result<bool, ApiError> {
    let r = sqlx::query(delete_product_sql())
        .bind(tenant_id)
        .bind(id)
        .execute(conn)
        .await
        .map_err(db_err_pub)?;
    Ok(r.rows_affected() > 0)
}

/// Simple catalog tables with identical CRUD shape. Table name is a
/// compile-time allowlist constant, never user input.
#[derive(Debug, Clone, Copy)]
pub enum SimpleTable {
    /// "Category"
    Category,
    /// "Brand"
    Brand,
    /// "Tag"
    Tag,
    /// "SizeChart"
    SizeChart,
    /// "Combo"
    Combo,
}

impl SimpleTable {
    fn name(self) -> &'static str {
        match self {
            Self::Category => "\"Category\"",
            Self::Brand => "\"Brand\"",
            Self::Tag => "\"Tag\"",
            Self::SizeChart => "\"SizeChart\"",
            Self::Combo => "\"Combo\"",
        }
    }
    /// Node not-found entity label.
    pub fn entity(self) -> &'static str {
        match self {
            Self::Category => "Category",
            Self::Brand => "Brand",
            Self::Tag => "Tag",
            Self::SizeChart => "Size chart",
            Self::Combo => "Combo",
        }
    }
}

/// List simple-table rows, optional isActive filter where column exists
/// (caller passes None for tables without it).
pub async fn list_simple(
    conn: &mut PgConnection,
    tenant_id: Uuid,
    table: SimpleTable,
    active_only: Option<bool>,
) -> Result<Vec<Value>, ApiError> {
    // Predicate built only when filtering: some tables (Tag/Combo)
    // have no isActive column and Postgres resolves columns eagerly.
    let filter = if active_only.is_some() {
        r#" AND t."isActive" = $2"#
    } else {
        ""
    };
    let sql = format!(
        r#"SELECT row_to_json(t) FROM {} t
           WHERE t.tenant_id = $1::uuid{filter}
           ORDER BY t."createdAt" DESC"#,
        table.name()
    );
    sqlx::query_scalar(sqlx::AssertSqlSafe(sql.as_str()))
        .bind(tenant_id)
        .bind(active_only)
        .fetch_all(conn)
        .await
        .map_err(db_err_pub)
}

/// Simple-table by-id SQL. Category/Brand/Tag/SizeChart/Combo ids
/// are all text (DDL); only tenant_id is uuid.
fn get_simple_sql(table: SimpleTable) -> String {
    format!(
        r#"SELECT row_to_json(t) FROM {} t WHERE t.tenant_id = $1::uuid AND t.id = $2::text"#,
        table.name()
    )
}

/// One simple-table row by id.
pub async fn get_simple(
    conn: &mut PgConnection,
    tenant_id: Uuid,
    table: SimpleTable,
    id: &str,
) -> Result<Option<Value>, ApiError> {
    let sql = get_simple_sql(table);
    sqlx::query_scalar(sqlx::AssertSqlSafe(sql.as_str()))
        .bind(tenant_id)
        .bind(id)
        .fetch_optional(conn)
        .await
        .map_err(db_err_pub)
}

fn delete_simple_sql(table: SimpleTable) -> String {
    format!(
        r#"DELETE FROM {} WHERE tenant_id = $1::uuid AND id = $2::text"#,
        table.name()
    )
}

/// Delete simple-table row; false when absent. Text id, as get_simple.
pub async fn delete_simple(
    conn: &mut PgConnection,
    tenant_id: Uuid,
    table: SimpleTable,
    id: &str,
) -> Result<bool, ApiError> {
    let sql = delete_simple_sql(table);
    let r = sqlx::query(sqlx::AssertSqlSafe(sql.as_str()))
        .bind(tenant_id)
        .bind(id)
        .execute(conn)
        .await
        .map_err(db_err_pub)?;
    Ok(r.rows_affected() > 0)
}

/// Insert name/slug-shaped row (Category/Brand/Tag share the shape;
/// extra columns default in DB). Returns created JSON.
pub async fn insert_named(
    conn: &mut PgConnection,
    tenant_id: Uuid,
    table: SimpleTable,
    name: &str,
    slug: &str,
) -> Result<Value, ApiError> {
    let sql = format!(
        r#"INSERT INTO {} (id, tenant_id, name, slug, "createdAt", "updatedAt")
           VALUES (gen_random_uuid(), $1::uuid, $2, $3, now(), now())
           RETURNING row_to_json({})"#,
        table.name(),
        table.name().trim_matches('"')
    );
    sqlx::query_scalar(sqlx::AssertSqlSafe(sql.as_str()))
        .bind(tenant_id)
        .bind(name)
        .bind(slug)
        .fetch_one(conn)
        .await
        .map_err(db_err_pub)
}

/// Size chart for a product slug (Node by-product/:slug).
pub async fn size_chart_by_product_slug(
    conn: &mut PgConnection,
    tenant_id: Uuid,
    slug: &str,
) -> Result<Option<Value>, ApiError> {
    sqlx::query_scalar(
        r#"SELECT row_to_json(sc) FROM "SizeChart" sc
           JOIN "Product" p ON p."sizeChartId" = sc.id AND p.tenant_id = sc.tenant_id
           WHERE sc.tenant_id = $1::uuid AND p.slug = $2 LIMIT 1"#,
    )
    .bind(tenant_id)
    .bind(slug)
    .fetch_optional(conn)
    .await
    .map_err(db_err_pub)
}

/// Attributes with nested values (Node findAll shape).
pub async fn list_attributes(
    conn: &mut PgConnection,
    tenant_id: Uuid,
) -> Result<Vec<Value>, ApiError> {
    sqlx::query_scalar(
        r#"SELECT to_jsonb(a) || jsonb_build_object('values',
               COALESCE((SELECT jsonb_agg(row_to_json(av) ORDER BY av."sortOrder")
                   FROM "AttributeValue" av
                   WHERE av."attributeId" = a.id AND av.tenant_id = a.tenant_id),
                   '[]'::jsonb))
           FROM "Attribute" a WHERE a.tenant_id = $1::uuid ORDER BY a."createdAt" DESC"#,
    )
    .bind(tenant_id)
    .fetch_all(conn)
    .await
    .map_err(db_err_pub)
}
