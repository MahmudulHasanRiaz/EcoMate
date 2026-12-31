//! Catalog write SQL (wave 2): generic allowlisted-column patch /
//! insert over JSON bodies. Column names + casts are compile-time
//! allowlists (Node DTO fields); values always bound. Money bound as
//! Decimal parsed from the JSON number's string form (exact, never
//! f64). Tenant predicate on every statement (RLS second line).
//! DDL (gate-a): entity id/FK columns are TEXT (Prisma uuid() is
//! client-side; ids may be cuid) — only tenant_id is uuid. Entity
//! ids bind as &str/String, generated ids gen_random_uuid()::text.

use rust_decimal::Decimal;
use serde_json::Value;
use sqlx::PgConnection;
use uuid::Uuid;

use super::dto::ApiError;
use super::repo::db_err_pub;
use ecomate_core::error::HttpError;

/// Column bind kind for allowlisted writes.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Col {
    /// text
    Text,
    /// numeric (exact Decimal)
    Money,
    /// integer
    Int,
    /// boolean
    Bool,
    /// jsonb
    Json,
    /// AvailabilityMode enum
    Availability,
    /// timestamp
    Ts,
}

impl Col {
    fn cast(self) -> &'static str {
        match self {
            Self::Text => "::text",
            Self::Money => "::numeric",
            Self::Int => "::bigint",
            Self::Bool => "::boolean",
            Self::Json => "::jsonb",
            Self::Availability => "::\"AvailabilityMode\"",
            Self::Ts => "::timestamptz",
        }
    }
}

fn dec(v: &Value) -> Option<Decimal> {
    match v {
        Value::Number(n) => n.to_string().parse().ok(),
        Value::String(s) => s.parse().ok(),
        _ => None,
    }
}

/// Bind one JSON value by column kind. Null binds typed NULL.
macro_rules! bind_col {
    ($q:expr, $kind:expr, $v:expr) => {{
        let v: &Value = $v;
        match $kind {
            Col::Text | Col::Availability | Col::Ts => $q.bind(v.as_str().map(str::to_string)),
            Col::Money => $q.bind(dec(v)),
            Col::Int => $q.bind(v.as_i64()),
            Col::Bool => $q.bind(v.as_bool()),
            Col::Json => $q.bind(if v.is_null() { None } else { Some(v.clone()) }),
        }
    }};
}

/// Normalized bind value for an explicit `slug` key (Boss
/// 2026-12-31 smart normalize); None for other keys/non-strings.
/// Empty string means garbage-only slug — caller rejects.
pub fn slug_bind_value(body: &Value, key: &str) -> Option<String> {
    if key != "slug" {
        return None;
    }
    body.get(key)
        .and_then(Value::as_str)
        .map(ecomate_domain::catalog::slugify)
}

fn reject_empty_slug(body: &Value, cols: &[(&str, &str, Col)]) -> Result<(), ApiError> {
    if cols.iter().any(|(key, _, _)| *key == "slug")
        && slug_bind_value(body, "slug").as_deref() == Some("")
    {
        return Err(ApiError(HttpError::bad_request("slug should not be empty")));
    }
    Ok(())
}

/// Patch allowlisted columns present in `body`; returns updated row
/// JSON or None when absent. `alias` maps body key -> column name.
pub async fn patch_row(
    conn: &mut PgConnection,
    table: &str,
    tenant_id: Uuid,
    id: &str,
    body: &Value,
    cols: &[(&str, &str, Col)],
) -> Result<Option<Value>, ApiError> {
    reject_empty_slug(body, cols)?;
    let present: Vec<(&str, &str, Col)> = cols
        .iter()
        .filter(|(key, _, _)| body.get(key).is_some())
        .copied()
        .collect();
    if present.is_empty() {
        let sql =
            format!("SELECT row_to_json(t) FROM {table} t WHERE t.tenant_id=$1::uuid AND t.id=$2");
        return sqlx::query_scalar(sqlx::AssertSqlSafe(sql.as_str()))
            .bind(tenant_id)
            .bind(id)
            .fetch_optional(&mut *conn)
            .await
            .map_err(db_err_pub);
    }
    let sets: Vec<String> = present
        .iter()
        .enumerate()
        .map(|(i, (_, col, kind))| format!("\"{col}\" = ${}{}", i + 3, kind.cast()))
        .collect();
    // Quoted whole-row ref required (see orders::repo_write).
    let sql = format!(
        "UPDATE {table} SET {}, \"updatedAt\" = now() \
         WHERE tenant_id = $1::uuid AND id = $2 RETURNING row_to_json({table})",
        sets.join(", ")
    );
    let mut q = sqlx::query_scalar(sqlx::AssertSqlSafe(sql.as_str()))
        .bind(tenant_id)
        .bind(id);
    for (key, _, kind) in &present {
        q = match slug_bind_value(body, key) {
            Some(slug) => q.bind(Some(slug)),
            None => bind_col!(q, *kind, &body[*key]),
        };
    }
    q.fetch_optional(&mut *conn).await.map_err(db_err_pub)
}

/// Insert allowlisted columns present in `body` (+ id/tenant/timestamps
/// when `stamps`). Returns created row JSON.
pub async fn insert_row(
    conn: &mut PgConnection,
    table: &str,
    tenant_id: Uuid,
    body: &Value,
    cols: &[(&str, &str, Col)],
    stamps: bool,
) -> Result<Value, ApiError> {
    reject_empty_slug(body, cols)?;
    let present: Vec<(&str, &str, Col)> = cols
        .iter()
        .filter(|(key, _, _)| body.get(key).is_some())
        .copied()
        .collect();
    let mut names = vec!["id".to_string(), "tenant_id".to_string()];
    let mut vals = vec!["gen_random_uuid()::text".to_string(), "$1".to_string()];
    for (i, (_, col, kind)) in present.iter().enumerate() {
        names.push(format!("\"{col}\""));
        vals.push(format!("${}{}", i + 2, kind.cast()));
    }
    if stamps {
        names.push("\"createdAt\"".into());
        names.push("\"updatedAt\"".into());
        vals.push("now()".into());
        vals.push("now()".into());
    }
    let sql = format!(
        "INSERT INTO {table} ({}) VALUES ({}) RETURNING row_to_json({table})",
        names.join(", "),
        vals.join(", ")
    );
    let mut q = sqlx::query_scalar(sqlx::AssertSqlSafe(sql.as_str())).bind(tenant_id);
    for (key, _, kind) in &present {
        q = match slug_bind_value(body, key) {
            Some(slug) => q.bind(Some(slug)),
            None => bind_col!(q, *kind, &body[*key]),
        };
    }
    q.fetch_one(&mut *conn).await.map_err(db_err_pub)
}

/// Product columns (UpdateProductDto -> Product; managedStockQuantity
/// aliases stock column per existing insert).
pub const PRODUCT_COLS: &[(&str, &str, Col)] = &[
    ("name", "name", Col::Text),
    ("slug", "slug", Col::Text),
    ("type", "type", Col::Text),
    ("description", "description", Col::Text),
    ("shortDesc", "shortDesc", Col::Text),
    ("basePrice", "basePrice", Col::Money),
    ("salePrice", "salePrice", Col::Money),
    ("sku", "sku", Col::Text),
    ("managedStockQuantity", "stock", Col::Int),
    ("availabilityMode", "availabilityMode", Col::Availability),
    ("standardCost", "standardCost", Col::Money),
    ("lowStockQty", "lowStockQty", Col::Int),
    ("weightGram", "weightGram", Col::Int),
    ("categoryId", "categoryId", Col::Text),
    ("brandId", "brandId", Col::Text),
    ("tags", "tags", Col::Json),
    ("images", "images", Col::Json),
    ("seoMeta", "seoMeta", Col::Json),
    ("isFeatured", "isFeatured", Col::Bool),
    ("isActive", "isActive", Col::Bool),
    ("sizeChartId", "sizeChartId", Col::Text),
    ("videoUrl", "videoUrl", Col::Text),
    ("detailRows", "detailRows", Col::Json),
    ("descriptionSections", "descriptionSections", Col::Json),
    ("customizations", "customizations", Col::Json),
    ("status", "status", Col::Text),
];

/// Recompute + persist effectivePrice from current row + variants
/// (Node syncEffectivePrice). Returns fresh product JSON.
pub async fn sync_effective_price(
    conn: &mut PgConnection,
    tenant_id: Uuid,
    id: &str,
) -> Result<Option<Value>, ApiError> {
    let row: Option<(Option<String>, Option<Decimal>, Option<Decimal>)> = sqlx::query_as(
        "SELECT type, \"basePrice\", \"salePrice\" FROM \"Product\" \
         WHERE tenant_id=$1::uuid AND id=$2",
    )
    .bind(tenant_id)
    .bind(id)
    .fetch_optional(&mut *conn)
    .await
    .map_err(db_err_pub)?;
    let Some((ty, base, sale)) = row else {
        return Ok(None);
    };
    let variants: Vec<(Option<Decimal>, Option<Decimal>)> = sqlx::query_as(
        "SELECT price, \"salePrice\" FROM \"ProductVariant\" \
         WHERE tenant_id=$1::uuid AND \"productId\"=$2",
    )
    .bind(tenant_id)
    .bind(id)
    .fetch_all(&mut *conn)
    .await
    .map_err(db_err_pub)?;
    let prices: Vec<ecomate_domain::catalog::VariantPrice> = variants
        .into_iter()
        .map(|(price, sale_price)| ecomate_domain::catalog::VariantPrice { price, sale_price })
        .collect();
    let effective = ecomate_domain::catalog::effective_price(ty.as_deref(), base, sale, &prices);
    sqlx::query(
        "UPDATE \"Product\" SET \"effectivePrice\"=$3, \"updatedAt\"=now() \
         WHERE tenant_id=$1::uuid AND id=$2",
    )
    .bind(tenant_id)
    .bind(id)
    .bind(effective)
    .execute(&mut *conn)
    .await
    .map_err(db_err_pub)?;
    super::repo::product_by_id(conn, tenant_id, id).await
}

/// Slug-taken SQL. Exclude compares against text "Product".id
/// (DDL), so $3 is text, never ::uuid.
fn slug_taken_sql() -> &'static str {
    "SELECT EXISTS(SELECT 1 FROM \"Product\" WHERE tenant_id=$1::uuid AND slug=$2 \
     AND ($3::text IS NULL OR id<>$3))"
}

/// Slug taken by another product?
pub async fn slug_taken(
    conn: &mut PgConnection,
    tenant_id: Uuid,
    slug: &str,
    exclude: Option<&str>,
) -> Result<bool, ApiError> {
    sqlx::query_scalar(slug_taken_sql())
        .bind(tenant_id)
        .bind(slug)
        .bind(exclude)
        .fetch_one(&mut *conn)
        .await
        .map_err(db_err_pub)
}

/// Delete many products; returns deleted count (bulk/delete legs
/// call remove() per id in Node — count parity only here).
pub async fn delete_products(
    conn: &mut PgConnection,
    tenant_id: Uuid,
    ids: &[String],
) -> Result<i64, ApiError> {
    let r = sqlx::query("DELETE FROM \"Product\" WHERE tenant_id=$1::uuid AND id = ANY($2)")
        .bind(tenant_id)
        .bind(ids)
        .execute(&mut *conn)
        .await
        .map_err(db_err_pub)?;
    Ok(r.rows_affected() as i64)
}

/// Variant columns (UpdateVariantDto).
pub const VARIANT_COLS: &[(&str, &str, Col)] = &[
    ("sku", "sku", Col::Text),
    ("price", "price", Col::Money),
    ("salePrice", "salePrice", Col::Money),
    ("standardCost", "standardCost", Col::Money),
    ("image", "image", Col::Text),
    ("images", "images", Col::Json),
    ("sortOrder", "sortOrder", Col::Int),
];

/// Variant belongs to product? Returns variant JSON.
pub async fn variant_of(
    conn: &mut PgConnection,
    tenant_id: Uuid,
    product_id: &str,
    variant_id: &str,
) -> Result<Option<Value>, ApiError> {
    sqlx::query_scalar(
        "SELECT row_to_json(v) FROM \"ProductVariant\" v \
         WHERE v.tenant_id=$1::uuid AND v.id=$2 AND v.\"productId\"=$3",
    )
    .bind(tenant_id)
    .bind(variant_id)
    .bind(product_id)
    .fetch_optional(&mut *conn)
    .await
    .map_err(db_err_pub)
}

/// Any order item linked to product variants / one variant?
pub async fn variant_has_orders(
    conn: &mut PgConnection,
    tenant_id: Uuid,
    product_id: Option<&str>,
    variant_id: Option<&str>,
) -> Result<bool, ApiError> {
    sqlx::query_scalar(
        "SELECT EXISTS(SELECT 1 FROM \"OrderItem\" oi \
         JOIN \"ProductVariant\" v ON v.id = oi.\"variantId\" \
         WHERE oi.tenant_id=$1::uuid \
           AND ($2::text IS NULL OR v.\"productId\"=$2) \
           AND ($3::text IS NULL OR oi.\"variantId\"=$3))",
    )
    .bind(tenant_id)
    .bind(product_id)
    .bind(variant_id)
    .fetch_one(&mut *conn)
    .await
    .map_err(db_err_pub)
}

/// Delete variants of product (all or one).
pub async fn delete_variants(
    conn: &mut PgConnection,
    tenant_id: Uuid,
    product_id: &str,
    variant_id: Option<&str>,
) -> Result<i64, ApiError> {
    let r = sqlx::query(
        "DELETE FROM \"ProductVariant\" WHERE tenant_id=$1::uuid AND \"productId\"=$2 \
         AND ($3::text IS NULL OR id=$3)",
    )
    .bind(tenant_id)
    .bind(product_id)
    .bind(variant_id)
    .execute(&mut *conn)
    .await
    .map_err(db_err_pub)?;
    Ok(r.rows_affected() as i64)
}

/// Reorder variants: sortOrder = position in orderedIds.
pub async fn reorder_variants(
    conn: &mut PgConnection,
    tenant_id: Uuid,
    product_id: &str,
    ordered: &[String],
) -> Result<(), ApiError> {
    for (i, vid) in ordered.iter().enumerate() {
        sqlx::query(
            "UPDATE \"ProductVariant\" SET \"sortOrder\"=$4, \"updatedAt\"=now() \
             WHERE tenant_id=$1::uuid AND \"productId\"=$2 AND id=$3",
        )
        .bind(tenant_id)
        .bind(product_id)
        .bind(vid)
        .bind(i as i64)
        .execute(&mut *conn)
        .await
        .map_err(db_err_pub)?;
    }
    Ok(())
}

/// Attribute values for generation: (id, attributeId, value).
pub async fn attribute_values(
    conn: &mut PgConnection,
    tenant_id: Uuid,
    attribute_ids: &[String],
    value_ids: Option<&[String]>,
) -> Result<Vec<(String, String, String)>, ApiError> {
    sqlx::query_as(
        "SELECT id, \"attributeId\", value FROM \"AttributeValue\" \
         WHERE tenant_id=$1::uuid AND \"attributeId\" = ANY($2) \
           AND ($3::text[] IS NULL OR id = ANY($3)) \
         ORDER BY \"sortOrder\", \"createdAt\"",
    )
    .bind(tenant_id)
    .bind(attribute_ids)
    .bind(value_ids)
    .fetch_all(&mut *conn)
    .await
    .map_err(db_err_pub)
}

/// Insert generated variant + attribute links. Returns variant id.
#[allow(clippy::too_many_arguments)]
pub async fn insert_variant(
    conn: &mut PgConnection,
    tenant_id: Uuid,
    product_id: &str,
    sku: &str,
    sort_order: i64,
    price: Option<Decimal>,
    sale_price: Option<Decimal>,
    standard_cost: Option<Decimal>,
    stock: i64,
    attribute_value_ids: &[String],
) -> Result<String, ApiError> {
    let id: String = sqlx::query_scalar(
        "INSERT INTO \"ProductVariant\" (id, tenant_id, \"productId\", sku, \"sortOrder\", \
           price, \"salePrice\", \"standardCost\", stock, \"createdAt\", \"updatedAt\") \
         VALUES (gen_random_uuid()::text, $1::uuid, $2, $3, $4, $5, $6, $7, $8, now(), now()) \
         RETURNING id",
    )
    .bind(tenant_id)
    .bind(product_id)
    .bind(sku)
    .bind(sort_order)
    .bind(price)
    .bind(sale_price)
    .bind(standard_cost)
    .bind(stock)
    .fetch_one(&mut *conn)
    .await
    .map_err(db_err_pub)?;
    for av in attribute_value_ids {
        sqlx::query(
            "INSERT INTO \"ProductVariantAttributeValue\" \
               (id, tenant_id, \"variantId\", \"attributeValueId\") \
             VALUES (gen_random_uuid()::text, $1::uuid, $2, $3) ON CONFLICT DO NOTHING",
        )
        .bind(tenant_id)
        .bind(id.as_str())
        .bind(av)
        .execute(&mut *conn)
        .await
        .map_err(db_err_pub)?;
    }
    Ok(id)
}

/// Category rows for tree/menu (menu = showInMenu + active only,
/// Node findMenuCategories; exact repo filter labelled unknown).
/// Category rows SQL. $3 public_only: active only + hide a
/// category whose products exist but none is publicly visible
/// (deactivated last product must not leave a storefront link);
/// truly empty categories stay (merchant/demo intent).
fn category_rows_sql() -> &'static str {
    "SELECT row_to_json(c) FROM \"Category\" c WHERE c.tenant_id=$1::uuid \
       AND (NOT $2 OR (c.\"showInMenu\" = true AND c.\"isActive\" = true)) \
       AND (NOT $3 OR (c.\"isActive\" = true \
         AND (NOT EXISTS (SELECT 1 FROM \"Product\" p \
                          WHERE p.tenant_id = c.tenant_id \
                            AND p.\"categoryId\" = c.id) \
              OR EXISTS (SELECT 1 FROM \"Product\" p \
                         WHERE p.tenant_id = c.tenant_id \
                           AND p.\"categoryId\" = c.id \
                           AND p.status = 'active' \
                           AND p.\"isActive\" = true)))) \
     ORDER BY c.\"menuSortOrder\", c.\"sortOrder\", c.\"createdAt\""
}

pub async fn category_rows(
    conn: &mut PgConnection,
    tenant_id: Uuid,
    menu_only: bool,
    public_only: bool,
) -> Result<Vec<Value>, ApiError> {
    sqlx::query_scalar(category_rows_sql())
        .bind(tenant_id)
        .bind(menu_only)
        .bind(public_only)
        .fetch_all(&mut *conn)
        .await
        .map_err(db_err_pub)
}

/// Tag facets: tags on >=1 visible product + _count.products.
/// Product->tag link via ProductTag join (shape assumed, verify DDL).
pub async fn tag_facets(conn: &mut PgConnection, tenant_id: Uuid) -> Result<Vec<Value>, ApiError> {
    sqlx::query_scalar(
        "SELECT to_jsonb(t) || jsonb_build_object('_count', \
           jsonb_build_object('products', count(p.id))) \
         FROM \"Tag\" t \
         JOIN \"ProductTag\" pt ON pt.\"tagId\" = t.id AND pt.tenant_id = t.tenant_id \
         JOIN \"Product\" p ON p.id = pt.\"productId\" AND p.tenant_id = t.tenant_id \
           AND p.\"isActive\" = true AND p.status = 'active' \
         WHERE t.tenant_id = $1::uuid GROUP BY t.id ORDER BY t.name",
    )
    .bind(tenant_id)
    .fetch_all(&mut *conn)
    .await
    .map_err(db_err_pub)
}

/// Merge tags: repoint product links (dedupe), delete remove tag.
/// Returns 'keep-not-found' / 'remove-not-found' / 'ok'.
pub async fn merge_tags(
    conn: &mut PgConnection,
    tenant_id: Uuid,
    keep: &str,
    remove: &str,
) -> Result<&'static str, ApiError> {
    for (id, label) in [(keep, "keep-not-found"), (remove, "remove-not-found")] {
        let exists: bool = sqlx::query_scalar(
            "SELECT EXISTS(SELECT 1 FROM \"Tag\" WHERE tenant_id=$1::uuid AND id=$2)",
        )
        .bind(tenant_id)
        .bind(id)
        .fetch_one(&mut *conn)
        .await
        .map_err(db_err_pub)?;
        if !exists {
            return Ok(label);
        }
    }
    sqlx::query(
        "INSERT INTO \"ProductTag\" (id, tenant_id, \"productId\", \"tagId\") \
         SELECT gen_random_uuid()::text, tenant_id, \"productId\", $3 FROM \"ProductTag\" \
         WHERE tenant_id=$1::uuid AND \"tagId\"=$2 ON CONFLICT DO NOTHING",
    )
    .bind(tenant_id)
    .bind(remove)
    .bind(keep)
    .execute(&mut *conn)
    .await
    .map_err(db_err_pub)?;
    sqlx::query("DELETE FROM \"ProductTag\" WHERE tenant_id=$1::uuid AND \"tagId\"=$2")
        .bind(tenant_id)
        .bind(remove)
        .execute(&mut *conn)
        .await
        .map_err(db_err_pub)?;
    sqlx::query("DELETE FROM \"Tag\" WHERE tenant_id=$1::uuid AND id=$2")
        .bind(tenant_id)
        .bind(remove)
        .execute(&mut *conn)
        .await
        .map_err(db_err_pub)?;
    Ok("ok")
}

/// Bulk delete tags; returns count.
pub async fn bulk_delete_tags(
    conn: &mut PgConnection,
    tenant_id: Uuid,
    ids: &[String],
) -> Result<i64, ApiError> {
    let r = sqlx::query("DELETE FROM \"Tag\" WHERE tenant_id=$1::uuid AND id = ANY($2)")
        .bind(tenant_id)
        .bind(ids)
        .execute(&mut *conn)
        .await
        .map_err(db_err_pub)?;
    Ok(r.rows_affected() as i64)
}

/// ComboItem insert SQL. id/productId/comboId are text (DDL);
/// quantity ($4) is a plain integer — never cast ::uuid.
fn combo_item_insert_sql() -> &'static str {
    "INSERT INTO \"ComboItem\" (id, tenant_id, \"comboId\", \"productId\", quantity, \
       \"createdAt\", \"updatedAt\") \
     VALUES (gen_random_uuid()::text, $1::uuid, $2, $3, $4, now(), now())"
}

/// Combo items replace: delete + insert {productId, quantity}.
pub async fn replace_combo_items(
    conn: &mut PgConnection,
    tenant_id: Uuid,
    combo_id: &str,
    items: &[Value],
) -> Result<(), ApiError> {
    sqlx::query("DELETE FROM \"ComboItem\" WHERE tenant_id=$1::uuid AND \"comboId\"=$2")
        .bind(tenant_id)
        .bind(combo_id)
        .execute(&mut *conn)
        .await
        .map_err(db_err_pub)?;
    for item in items {
        let Some(pid) = item
            .get("productId")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
        else {
            return Err(ApiError(HttpError::bad_request("Invalid combo item")));
        };
        sqlx::query(combo_item_insert_sql())
            .bind(tenant_id)
            .bind(combo_id)
            .bind(pid)
            .bind(item.get("quantity").and_then(Value::as_i64).unwrap_or(1))
            .execute(&mut *conn)
            .await
            .map_err(db_err_pub)?;
    }
    Ok(())
}

/// Combo with items JSON.
pub async fn combo_with_items(
    conn: &mut PgConnection,
    tenant_id: Uuid,
    id: &str,
) -> Result<Option<Value>, ApiError> {
    sqlx::query_scalar(
        "SELECT to_jsonb(c) || jsonb_build_object('items', COALESCE((\
           SELECT jsonb_agg(row_to_json(ci)) FROM \"ComboItem\" ci \
           WHERE ci.\"comboId\" = c.id AND ci.tenant_id = c.tenant_id), '[]'::jsonb)) \
         FROM \"Combo\" c WHERE c.tenant_id=$1::uuid AND c.id=$2",
    )
    .bind(tenant_id)
    .bind(id)
    .fetch_optional(&mut *conn)
    .await
    .map_err(db_err_pub)
}

#[cfg(test)]
mod tests {
    use super::{
        Col, PRODUCT_COLS, category_rows_sql, combo_item_insert_sql, slug_bind_value,
        slug_taken_sql,
    };
    use serde_json::json;

    #[test]
    fn slug_bind_value_normalizes_explicit_slug() {
        let body = json!({"slug": " Premium Panjabi (Eid) ", "name": "x"});
        assert_eq!(
            slug_bind_value(&body, "slug").as_deref(),
            Some("premium-panjabi-eid")
        );
        // Non-slug keys and non-strings pass through untouched.
        assert_eq!(slug_bind_value(&body, "name"), None);
        assert_eq!(slug_bind_value(&json!({"slug": null}), "slug"), None);
        // Garbage-only slug normalizes to empty (caller rejects).
        assert_eq!(
            slug_bind_value(&json!({"slug": "!!!"}), "slug").as_deref(),
            Some("")
        );
    }

    #[test]
    fn slug_taken_exclude_binds_text_not_uuid() {
        let sql = slug_taken_sql();
        assert!(sql.contains("($3::text IS NULL OR id<>$3)"), "{sql}");
        assert!(!sql.contains("$3::uuid"), "{sql}");
    }

    #[test]
    fn category_rows_public_hides_dead_categories() {
        let sql = category_rows_sql();
        assert!(sql.contains("NOT $3"), "{sql}");
        assert!(sql.contains("NOT EXISTS"), "{sql}");
        assert!(sql.contains("p.status = 'active'"), "{sql}");
    }

    #[test]
    fn combo_item_quantity_is_plain_int_and_ids_text() {
        let sql = combo_item_insert_sql();
        assert!(sql.contains("gen_random_uuid()::text"), "{sql}");
        assert!(sql.contains("$4, now()"), "{sql}");
        assert!(!sql.contains("$4::uuid"), "{sql}");
        // Only tenant_id ($1) keeps the uuid cast.
        assert_eq!(sql.matches("::uuid").count(), 1, "{sql}");
    }

    #[test]
    fn product_fk_cols_bind_text_not_uuid() {
        for key in ["categoryId", "brandId", "sizeChartId"] {
            let kind = PRODUCT_COLS
                .iter()
                .find(|(k, _, _)| *k == key)
                .map(|(_, _, kind)| *kind);
            assert_eq!(kind, Some(Col::Text), "{key}");
        }
    }
}
