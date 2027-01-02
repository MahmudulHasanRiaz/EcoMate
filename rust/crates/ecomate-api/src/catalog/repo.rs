//! Catalog SQL only (PLAN §2): parameterized, tenant-scoped by RLS
//! GUC set in `with_tenant` plus explicit `tenant_id` predicates
//! mirroring Node repositories. Tables: "Product", "ProductVariant",
//! "Category", "Brand", "Tag", "Attribute", "AttributeValue",
//! "SizeChart", "Combo" (column shapes from Node drizzle repos,
//! main `69d487c`).

use rust_decimal::Decimal;
use serde_json::{Value, json};
use sqlx::PgConnection;
use uuid::Uuid;

use super::dto::{ApiError, ProductListQuery};
use ecomate_core::error::HttpError;
use ecomate_domain::catalog::{normalize_slug, slugify};

pub(super) fn db_err_pub(e: sqlx::Error) -> ApiError {
    if let sqlx::Error::Database(db) = &e
        && db.code().as_deref() == Some("23505")
    {
        return ApiError::slug_exists();
    }
    tracing::error!(error = %e, "catalog query failed");
    ApiError(HttpError::internal())
}

/// Node product row (Prisma/Drizzle list+detail include): scalars
/// with tenantId (not tenant_id) and managedStockQuantity (the
/// "stock" column — raw to_jsonb leaked `stock`, so every admin
/// stock cell read managedStockQuantity=undefined and totals went
/// NaN), category/brand summaries, variants with attributeValues,
/// plus _phys* sums shape_product folds into availableStock
/// (Node enrichProductsWithAvailableStock) and then removes.
const PRODUCT_JSON: &str = r#"((to_jsonb(p) - 'tenant_id' - 'stock') || jsonb_build_object(
    'tenantId', p.tenant_id::text,
    'managedStockQuantity', p.stock,
    '_physQty', COALESCE((SELECT SUM(pi.quantity) FROM "PhysicalInventory" pi
        WHERE pi.tenant_id = p.tenant_id AND pi."productId" = p.id
          AND pi."variantId" IS NULL), 0),
    '_physRes', COALESCE((SELECT SUM(pi."reservedQuantity") FROM "PhysicalInventory" pi
        WHERE pi.tenant_id = p.tenant_id AND pi."productId" = p.id
          AND pi."variantId" IS NULL), 0),
    'category', (SELECT CASE WHEN c.id IS NULL THEN NULL ELSE
        jsonb_build_object('id', c.id, 'name', c.name, 'slug', c.slug) END
        FROM "Category" c
        WHERE c.id = p."categoryId" AND c.tenant_id = p.tenant_id),
    'brand', (SELECT CASE WHEN b.id IS NULL THEN NULL ELSE
        jsonb_build_object('id', b.id, 'name', b.name, 'slug', b.slug,
            'logo', b.logo, 'isActive', b."isActive") END
        FROM "Brand" b
        WHERE b.id = p."brandId" AND b.tenant_id = p.tenant_id),
    'variants', COALESCE((SELECT jsonb_agg(
        ((to_jsonb(v) - 'tenant_id' - 'stock') || jsonb_build_object(
            'tenantId', v.tenant_id::text,
            'managedStockQuantity', v.stock,
            '_vPhys', COALESCE((SELECT SUM(pi.quantity) FROM "PhysicalInventory" pi
                WHERE pi.tenant_id = v.tenant_id AND pi."variantId" = v.id), 0),
            '_vRes', COALESCE((SELECT SUM(pi."reservedQuantity") FROM "PhysicalInventory" pi
                WHERE pi.tenant_id = v.tenant_id AND pi."variantId" = v.id), 0),
            'attributeValues', COALESCE((SELECT jsonb_agg(jsonb_build_object(
                    'attributeValue', CASE WHEN av.id IS NULL THEN NULL ELSE
                        jsonb_build_object('id', av.id, 'value', av.value,
                            'attribute', CASE WHEN a.id IS NULL THEN NULL ELSE
                                jsonb_build_object('id', a.id, 'name', a.name) END)
                    END)
                    ORDER BY av."attributeId", av."sortOrder", pvav.id)
                FROM "ProductVariantAttributeValue" pvav
                LEFT JOIN "AttributeValue" av
                    ON av.id = pvav."attributeValueId" AND av.tenant_id = v.tenant_id
                LEFT JOIN "Attribute" a
                    ON a.id = av."attributeId" AND a.tenant_id = v.tenant_id
                WHERE pvav.tenant_id = v.tenant_id AND pvav."variantId" = v.id),
                '[]'::jsonb)))
        ORDER BY v."sortOrder", v.id)
        FROM "ProductVariant" v
        WHERE v."productId" = p.id AND v.tenant_id = p.tenant_id), '[]'::jsonb)))"#;

/// Rename raw DB keys on a product/variant row to the Node wire
/// names and fold _phys* sums into availableStock. Idempotent:
/// already-shaped rows (PRODUCT_JSON) pass through with only the
/// availableStock computation applied. Write-path returns
/// (row_to_json) carry no _phys*, so INVENTORY_CONTROLLED reads
/// physical 0 there — list/detail reads carry the real sums.
pub fn shape_variant(v: &mut Value, mode: &str) {
    let Some(o) = v.as_object_mut() else { return };
    if let Some(t) = o.remove("tenant_id") {
        o.entry("tenantId".to_string()).or_insert(t);
    }
    if let Some(stock) = o.remove("stock") {
        o.entry("managedStockQuantity".to_string()).or_insert(stock);
    }
    let phys = o.remove("_vPhys").and_then(|x| x.as_i64()).unwrap_or(0);
    let phys_res = o.remove("_vRes").and_then(|x| x.as_i64()).unwrap_or(0);
    let managed = o
        .get("managedStockQuantity")
        .and_then(Value::as_i64)
        .unwrap_or(0);
    let reserved = o.get("reservedStock").and_then(Value::as_i64).unwrap_or(0);
    let available = match mode {
        "MANAGED_STOCK" => json!(managed - reserved),
        "INVENTORY_CONTROLLED" => json!(phys - phys_res),
        "ALWAYS_IN_STOCK" => Value::Null,
        _ => json!(0),
    };
    o.insert("availableStock".to_string(), available);
    o.entry("attributeValues".to_string())
        .or_insert_with(|| json!([]));
}

/// Shape one product row (see shape_variant). Variable products
/// aggregate ACTIVE variants only (Node enrich rule); simple
/// products use their own managed/physical (variantId-null) sums.
pub fn shape_product(p: &mut Value) {
    let mode = p["availabilityMode"]
        .as_str()
        .unwrap_or_default()
        .to_string();
    let variable = p["type"].as_str() == Some("variable");
    if let Some(variants) = p.get_mut("variants").and_then(Value::as_array_mut) {
        for v in variants.iter_mut() {
            shape_variant(v, &mode);
        }
    }
    let Some(o) = p.as_object_mut() else { return };
    if let Some(t) = o.remove("tenant_id") {
        o.entry("tenantId".to_string()).or_insert(t);
    }
    if let Some(stock) = o.remove("stock") {
        o.entry("managedStockQuantity".to_string()).or_insert(stock);
    }
    let phys = o.remove("_physQty").and_then(|x| x.as_i64()).unwrap_or(0);
    let phys_res = o.remove("_physRes").and_then(|x| x.as_i64()).unwrap_or(0);
    let active: Vec<&Value> = o
        .get("variants")
        .and_then(Value::as_array)
        .map(|vs| {
            vs.iter()
                .filter(|v| v["isActive"].as_bool() != Some(false))
                .collect()
        })
        .unwrap_or_default();
    let managed_available = if variable {
        active
            .iter()
            .map(|v| {
                v["managedStockQuantity"].as_i64().unwrap_or(0)
                    - v["reservedStock"].as_i64().unwrap_or(0)
            })
            .sum()
    } else {
        o.get("managedStockQuantity")
            .and_then(Value::as_i64)
            .unwrap_or(0)
            - o.get("reservedStock").and_then(Value::as_i64).unwrap_or(0)
    };
    // Variant physical sums were folded into variant availableStock
    // above; for INVENTORY_CONTROLLED that is exactly phys-reserved.
    let physical_available = if variable {
        active
            .iter()
            .map(|v| v["availableStock"].as_i64().unwrap_or(0))
            .sum()
    } else {
        phys - phys_res
    };
    let available = match mode.as_str() {
        "MANAGED_STOCK" => json!(managed_available),
        "INVENTORY_CONTROLLED" => json!(physical_available),
        "ALWAYS_IN_STOCK" => Value::Null,
        _ => json!(0),
    };
    o.insert("availableStock".to_string(), available);
    o.entry("variants".to_string()).or_insert_with(|| json!([]));
    o.entry("category".to_string()).or_insert(Value::Null);
    o.entry("brand".to_string()).or_insert(Value::Null);
}

/// Product list SQL. Search ($2) covers name/slug/product SKU
/// AND variant SKU — barcode scan is SKU match (no barcode
/// column), so a scanned variant code must find its product
/// (inbox/POS picker, Boss 2026-12-31). $4 categoryId binds as text: tenant ids are
/// text columns, and `text = uuid` has no operator in Postgres.
/// $9 status: 'draft' filters drafts; 'active' (admin Published
/// tab) is status active AND switch ON — a switch-OFF product must
/// not sit in Published (cycle-11); 'inactive' is its own tab so
/// switch-OFF rows stay reachable to switch back on. Anything else
/// (incl. absent — the public list) hides drafts
/// (`status <> 'draft'`). Without this, drafts leaked into
/// the public total (staging: public 26 vs admin Active 22).
/// Dashboard totalProducts is a different definition in both
/// stacks (`isActive = true`, deactivated excluded), so it can
/// legitimately sit below the Active-tab count.
#[cfg(test)]
fn list_products_sql(order_col: &str, dir: &str) -> String {
    list_products_sql_website(order_col, dir, false)
}

/// Phase 4 per-website read path. `website=false` (no resolved
/// website / flag off / staff) returns the legacy SQL
/// byte-identical. `website=true` binds the website id as $15:
/// hidden-on-this-website products are excluded in SQL (search
/// included — same query), price filter/sort use the override
/// effective price, and the JSON presentation carries the
/// override base/sale/effective prices (semantics in
/// crate::website_commerce). Exceptions-only LEFT JOIN on the
/// override PK: no row = visible at tenant price.
// Category predicate shared by both list SQL variants. $4 is the
// category id, `slug_param` the category slug (the storefront
// sends `?category=<slug>`); either selects that category AND
// its descendants (parent `food` must include child
// `food-grocery` products, and the child alone only its own).
// UNION (not UNION ALL) keeps a parentId cycle from recursing
// forever; every leg stays tenant-scoped. An unknown id/slug
// matches no category, so the list is empty — never unfiltered.
fn category_filter_sql(slug_param: &str) -> String {
    format!(
        r#"AND (($4::text IS NULL AND {slug_param}::text IS NULL)
             OR p."categoryId" IN (
               WITH RECURSIVE category_tree AS (
                 SELECT c.id FROM "Category" c
                 WHERE c.tenant_id = $1::uuid
                   AND (($4::text IS NOT NULL AND c.id = $4)
                        OR ({slug_param}::text IS NOT NULL AND c.slug = {slug_param}))
                 UNION
                 SELECT child.id FROM "Category" child
                 JOIN category_tree parent ON child."parentId" = parent.id
                 WHERE child.tenant_id = $1::uuid
               ) SELECT id FROM category_tree))"#
    )
}

fn list_products_sql_website(order_col: &str, dir: &str, website: bool) -> String {
    // Slug binds after the legacy $1..$14; the website variant
    // already spends $15 on the website id, so slug is $16 there.
    let category_filter = category_filter_sql(if website { "$16" } else { "$15" });
    if !website {
        return format!(
            r#"SELECT {PRODUCT_JSON} AS j, count(*) OVER () AS total
           FROM "Product" p
           WHERE p.tenant_id = $1::uuid
             AND ($2::text IS NULL OR p.name ILIKE '%' || $2 || '%'
                  OR p.slug ILIKE '%' || $2 || '%' OR p.sku ILIKE '%' || $2 || '%'
                  OR EXISTS (SELECT 1 FROM "ProductVariant" v
                             WHERE v."productId" = p.id
                               AND v.tenant_id = p.tenant_id
                               AND v.sku ILIKE '%' || $2 || '%'))
             AND ($3::text IS NULL OR p.type = $3)
             {category_filter}
             AND ($5::numeric IS NULL OR p."effectivePrice" >= $5)
             AND ($6::numeric IS NULL OR p."effectivePrice" <= $6)
             AND ($7::bool IS NULL OR p."isActive" = $7)
             AND ($8::bool IS NULL OR p."isFeatured" = $8)
             AND (CASE WHEN $9::text = 'draft' THEN p.status = 'draft'
                       WHEN $9::text = 'active'
                         THEN p.status = 'active' AND p."isActive" = true
                       WHEN $9::text = 'inactive'
                         THEN p.status = 'active' AND p."isActive" = false
                       ELSE p.status <> 'draft' END)
             AND ($10::text[] IS NULL OR p.id::text = ANY($10))
             AND ($11::text IS NULL OR EXISTS (SELECT 1 FROM "Brand" b
                    WHERE b.id = p."brandId" AND b.tenant_id = p.tenant_id
                      AND b.slug = $11))
             AND ($12::bool IS NULL OR (p.stock > COALESCE(p."reservedStock",0)) = $12)
           ORDER BY {order_col} {dir}, p.id
           LIMIT $13 OFFSET $14"#
        );
    }
    // Price sort column swaps to the override expression; the
    // caller passes the legacy column names, map the price one.
    let order_col = if order_col == "p.\"effectivePrice\"" {
        WEBSITE_EFFECTIVE_PRICE
    } else {
        order_col
    };
    format!(
        r#"SELECT ({PRODUCT_JSON} || jsonb_build_object(
             'basePrice', COALESCE(wo.price_override, p."basePrice"),
             'salePrice', CASE WHEN wo.sale_price_override IS NOT NULL
                               THEN wo.sale_price_override
                               WHEN wo.price_override IS NOT NULL THEN NULL
                               ELSE p."salePrice" END,
             'effectivePrice', {WEBSITE_EFFECTIVE_PRICE})) AS j,
           count(*) OVER () AS total
           FROM "Product" p
           LEFT JOIN "ProductWebsiteOverride" wo
             ON wo.tenant_id = p.tenant_id AND wo.website_id = $15::uuid
            AND wo.product_id = p.id
           WHERE p.tenant_id = $1::uuid
             AND COALESCE(wo.hidden, false) = false
             AND ($2::text IS NULL OR p.name ILIKE '%' || $2 || '%'
                  OR p.slug ILIKE '%' || $2 || '%' OR p.sku ILIKE '%' || $2 || '%'
                  OR EXISTS (SELECT 1 FROM "ProductVariant" v
                             WHERE v."productId" = p.id
                               AND v.tenant_id = p.tenant_id
                               AND v.sku ILIKE '%' || $2 || '%'))
             AND ($3::text IS NULL OR p.type = $3)
             {category_filter}
             AND ($5::numeric IS NULL OR {WEBSITE_EFFECTIVE_PRICE} >= $5)
             AND ($6::numeric IS NULL OR {WEBSITE_EFFECTIVE_PRICE} <= $6)
             AND ($7::bool IS NULL OR p."isActive" = $7)
             AND ($8::bool IS NULL OR p."isFeatured" = $8)
             AND (CASE WHEN $9::text = 'draft' THEN p.status = 'draft'
                       WHEN $9::text = 'active'
                         THEN p.status = 'active' AND p."isActive" = true
                       WHEN $9::text = 'inactive'
                         THEN p.status = 'active' AND p."isActive" = false
                       ELSE p.status <> 'draft' END)
             AND ($10::text[] IS NULL OR p.id::text = ANY($10))
             AND ($11::text IS NULL OR EXISTS (SELECT 1 FROM "Brand" b
                    WHERE b.id = p."brandId" AND b.tenant_id = p.tenant_id
                      AND b.slug = $11))
             AND ($12::bool IS NULL OR (p.stock > COALESCE(p."reservedStock",0)) = $12)
           ORDER BY {order_col} {dir}, p.id
           LIMIT $13 OFFSET $14"#
    )
}

/// Override effective price (website_commerce semantics).
const WEBSITE_EFFECTIVE_PRICE: &str =
    "COALESCE(wo.sale_price_override, wo.price_override, p.\"effectivePrice\")";

#[cfg(test)]
mod tests {
    use super::{
        SimpleTable, delete_product_sql, delete_simple_sql, get_simple_sql,
        list_categories_public_sql, list_products_sql, list_products_sql_website,
        product_by_id_sql, product_by_slug_sql, sku_available_sql,
    };

    /// Node buildWhere: drafts hidden from every listing unless
    /// status='draft' is explicit; absent/other status must not
    /// fall through to "all rows" (public list leaked drafts).
    #[test]
    fn list_hides_drafts_by_default_like_node() {
        let sql = list_products_sql("p.\"createdAt\"", "DESC");
        assert!(sql.contains("WHEN $9::text = 'draft'"), "{sql}");
        assert!(
            sql.contains("THEN p.status = 'active' AND p.\"isActive\" = true"),
            "{sql}"
        );
        assert!(
            sql.contains("THEN p.status = 'active' AND p.\"isActive\" = false"),
            "{sql}"
        );
        assert!(sql.contains("ELSE p.status <> 'draft' END"), "{sql}");
        assert!(
            !sql.contains("($9::text IS NULL OR p.status = $9)"),
            "{sql}"
        );
    }

    /// Phase 4 dark guarantee: no website context = legacy SQL
    /// byte-identical, no override table referenced (safe
    /// before Phase 1 DDL exists anywhere).
    #[test]
    fn list_search_covers_variant_sku_for_scan() {
        for website in [false, true] {
            let sql = list_products_sql_website("p.\"createdAt\"", "DESC", website);
            assert!(
                sql.contains("v.sku ILIKE '%' || $2 || '%'"),
                "variant SKU search missing (website={website}): {sql}"
            );
            assert!(sql.contains("v.tenant_id = p.tenant_id"), "{sql}");
        }
    }

    #[test]
    fn website_sql_dark_is_legacy_byte_identical() {
        for col in ["p.\"createdAt\"", "p.\"effectivePrice\"", "p.name"] {
            assert_eq!(
                list_products_sql_website(col, "DESC", false),
                list_products_sql(col, "DESC")
            );
            assert!(!list_products_sql(col, "DESC").contains("ProductWebsiteOverride"));
        }
        let slug = product_by_slug_sql(false);
        assert!(!slug.contains("ProductWebsiteOverride"), "{slug}");
        assert!(!slug.contains("$4"), "{slug}");
    }

    #[test]
    fn website_sql_hides_and_overrides_price() {
        let sql = list_products_sql_website("p.\"effectivePrice\"", "ASC", true);
        assert!(
            sql.contains("LEFT JOIN \"ProductWebsiteOverride\" wo"),
            "{sql}"
        );
        assert!(sql.contains("wo.website_id = $15::uuid"), "{sql}");
        assert!(sql.contains("COALESCE(wo.hidden, false) = false"), "{sql}");
        // Filter + sort + presentation all use override price.
        assert_eq!(
            sql.matches("COALESCE(wo.sale_price_override, wo.price_override")
                .count(),
            4,
            "{sql}"
        );
        let slug = product_by_slug_sql(true);
        assert!(slug.contains("wo.website_id = $4::uuid"), "{slug}");
        assert!(
            slug.contains("COALESCE(wo.hidden, false) = false"),
            "{slug}"
        );
    }

    #[test]
    fn public_categories_hide_dead_but_keep_empty() {
        let sql = list_categories_public_sql();
        assert!(sql.contains("t.\"isActive\" = true"), "{sql}");
        assert!(sql.contains("NOT EXISTS"), "{sql}");
        assert!(sql.contains("p.status = 'active'"), "{sql}");
        assert!(sql.contains("p.\"isActive\" = true"), "{sql}");
    }

    #[test]
    fn category_filter_binds_text_not_uuid() {
        let sql = list_products_sql("p.\"createdAt\"", "DESC");
        assert!(sql.contains("$4::text IS NULL"), "{sql}");
        assert!(sql.contains("c.id = $4"), "{sql}");
        assert!(!sql.contains("$4::uuid"));
    }

    /// Storefront sends `?category=<slug>` (food / food-grocery):
    /// the slug must reach SQL (it was dropped by the DTO, so all
    /// products listed), and a parent category must include its
    /// descendants while a child stays scoped to its subtree.
    #[test]
    fn category_slug_filter_includes_descendants() {
        for (website, slug_param) in [(false, "$15"), (true, "$16")] {
            let sql = list_products_sql_website("p.\"createdAt\"", "DESC", website);
            assert!(
                sql.contains(&format!("c.slug = {slug_param}")),
                "slug predicate missing (website={website}): {sql}"
            );
            assert!(
                sql.contains("WITH RECURSIVE category_tree"),
                "descendant recursion missing (website={website}): {sql}"
            );
            assert!(
                sql.contains(r#"child."parentId" = parent.id"#),
                "parent/child join missing (website={website}): {sql}"
            );
            // Tenant scope on both recursion legs + cycle safety.
            assert_eq!(sql.matches("tenant_id = $1::uuid").count(), 3, "{sql}");
            assert!(sql.contains("UNION\n"), "{sql}");
            assert!(!sql.contains("UNION ALL"), "{sql}");
            // No filter = both params null; unknown slug/id matches
            // no category (empty list), never the whole catalogue.
            assert!(
                sql.contains(&format!(
                    "($4::text IS NULL AND {slug_param}::text IS NULL)"
                )),
                "{sql}"
            );
        }
    }

    #[test]
    fn product_shape_renames_stock_and_computes_available() {
        // Raw row_to_json shape that made admin stock undefined/NaN.
        let mut p = serde_json::json!({
            "tenant_id": "t1", "id": "p1", "type": "simple",
            "availabilityMode": "MANAGED_STOCK", "stock": 10,
            "reservedStock": 3, "_physQty": 99, "_physRes": 1,
            "variants": []
        });
        super::shape_product(&mut p);
        assert_eq!(p["managedStockQuantity"], 10);
        assert_eq!(p["availableStock"], 7);
        assert_eq!(p["tenantId"], "t1");
        assert!(p.get("stock").is_none());
        assert!(p.get("tenant_id").is_none());
        assert!(p.get("_physQty").is_none());
        assert_eq!(p["category"], serde_json::Value::Null);
    }

    #[test]
    fn variable_product_available_sums_active_variants_only() {
        let mut p = serde_json::json!({
            "tenantId": "t1", "id": "p1", "type": "variable",
            "availabilityMode": "INVENTORY_CONTROLLED",
            "managedStockQuantity": 0, "reservedStock": 0,
            "_physQty": 50, "_physRes": 5,
            "variants": [
                {"id": "v1", "isActive": true, "stock": 4, "reservedStock": 1,
                 "_vPhys": 8, "_vRes": 2, "tenant_id": "t1"},
                {"id": "v2", "isActive": false, "stock": 9, "reservedStock": 0,
                 "_vPhys": 100, "_vRes": 0, "tenant_id": "t1"}
            ]
        });
        super::shape_product(&mut p);
        // Physical: active variant 8-2 only; inactive 100 excluded,
        // simple-row _phys* ignored for variable products.
        assert_eq!(p["availableStock"], 6);
        assert_eq!(p["variants"][0]["managedStockQuantity"], 4);
        assert_eq!(p["variants"][0]["availableStock"], 6);
        assert_eq!(p["variants"][0]["tenantId"], "t1");
        assert!(p["variants"][0].get("stock").is_none());
        assert_eq!(p["variants"][0]["attributeValues"], serde_json::json!([]));
    }

    #[test]
    fn always_in_stock_available_is_null_not_nan() {
        let mut p = serde_json::json!({
            "id": "p1", "type": "simple", "availabilityMode": "ALWAYS_IN_STOCK",
            "stock": 0, "reservedStock": 0, "variants": []
        });
        super::shape_product(&mut p);
        assert_eq!(p["availableStock"], serde_json::Value::Null);
        assert_eq!(p["managedStockQuantity"], 0);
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
#[allow(clippy::too_many_arguments)]
pub async fn list_products(
    conn: &mut PgConnection,
    tenant_id: Uuid,
    q: &ProductListQuery,
    page: i64,
    per_page: i64,
    sort: Option<&str>,
    ascending: bool,
    website_id: Option<Uuid>,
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
    let sql = list_products_sql_website(order_col, dir, website_id.is_some());
    let mut query = sqlx::query_as(sqlx::AssertSqlSafe(sql.as_str()))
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
        .bind((page - 1) * per_page);
    if let Some(website_id) = website_id {
        query = query.bind(website_id);
    }
    // Category slug ($15 legacy / $16 website): slugified like the
    // product-slug lookup so `Food Grocery` and `food-grocery`
    // resolve the same; a slug that slugifies to empty stays a
    // filter (matches nothing) instead of widening to all.
    let category_slug = q.category.as_deref().map(slugify);
    query = query.bind(category_slug.as_deref());
    let rows: Vec<(Value, i64)> = query.fetch_all(conn).await.map_err(db_err_pub)?;
    let total = rows.first().map(|r| r.1).unwrap_or(0);
    Ok((
        rows.into_iter()
            .map(|(mut r, _)| {
                shape_product(&mut r);
                r
            })
            .collect(),
        total,
    ))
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
    let mut row: Option<Value> = sqlx::query_scalar(sqlx::AssertSqlSafe(sql.as_str()))
        .bind(tenant_id)
        .bind(id)
        .fetch_optional(conn)
        .await
        .map_err(db_err_pub)?;
    if let Some(p) = row.as_mut() {
        shape_product(p);
    }
    Ok(row)
}

fn product_by_slug_sql(website: bool) -> String {
    if !website {
        return format!(
            r#"SELECT {PRODUCT_JSON} FROM "Product" p
           WHERE p.tenant_id = $1::uuid AND p.slug = $2
             AND ($3 OR (p."isActive" = true AND p.status = 'active'))"#
        );
    }
    format!(
        r#"SELECT ({PRODUCT_JSON} || jsonb_build_object(
             'basePrice', COALESCE(wo.price_override, p."basePrice"),
             'salePrice', CASE WHEN wo.sale_price_override IS NOT NULL
                               THEN wo.sale_price_override
                               WHEN wo.price_override IS NOT NULL THEN NULL
                               ELSE p."salePrice" END,
             'effectivePrice', {WEBSITE_EFFECTIVE_PRICE}))
           FROM "Product" p
           LEFT JOIN "ProductWebsiteOverride" wo
             ON wo.tenant_id = p.tenant_id AND wo.website_id = $4::uuid
            AND wo.product_id = p.id
           WHERE p.tenant_id = $1::uuid AND p.slug = $2
             AND COALESCE(wo.hidden, false) = false
             AND ($3 OR (p."isActive" = true AND p.status = 'active'))"#
    )
}

/// One product by slug; public callers see ACTIVE only (Node F16).
/// Phase 4: with a website context, a product hidden on that
/// website 404s by direct slug too, and prices present the
/// override. Staff callers pass `None` (handler) and keep the
/// legacy SQL byte-identical.
pub async fn product_by_slug(
    conn: &mut PgConnection,
    tenant_id: Uuid,
    slug: &str,
    staff: bool,
    website_id: Option<Uuid>,
) -> Result<Option<Value>, ApiError> {
    let slug = slugify(slug);
    let sql = product_by_slug_sql(website_id.is_some());
    let mut query = sqlx::query_scalar(sqlx::AssertSqlSafe(sql.as_str()))
        .bind(tenant_id)
        .bind(slug)
        .bind(staff);
    if let Some(website_id) = website_id {
        query = query.bind(website_id);
    }
    let mut row: Option<Value> = query.fetch_optional(conn).await.map_err(db_err_pub)?;
    if let Some(p) = row.as_mut() {
        shape_product(p);
    }
    Ok(row)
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
    .bind(slugify(slug))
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
    let mut row: Value = sqlx::query_scalar(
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
    .bind(normalize_slug(
        body["slug"].as_str().unwrap_or_default(),
        body["name"].as_str().unwrap_or_default(),
    ))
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
    shape_product(&mut row);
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

/// Public category list SQL: active only; hide a category whose
/// products exist but none is publicly visible (status active +
/// switch ON) — deactivating a category's last product must not
/// leave its link on the storefront. Truly empty categories stay.
fn list_categories_public_sql() -> &'static str {
    r#"SELECT row_to_json(t) FROM "Category" t
       WHERE t.tenant_id = $1::uuid AND t."isActive" = true
         AND (NOT EXISTS (SELECT 1 FROM "Product" p
                          WHERE p.tenant_id = t.tenant_id
                            AND p."categoryId" = t.id)
              OR EXISTS (SELECT 1 FROM "Product" p
                         WHERE p.tenant_id = t.tenant_id
                           AND p."categoryId" = t.id
                           AND p.status = 'active'
                           AND p."isActive" = true))
       ORDER BY t."createdAt" DESC"#
}

/// Public categories (see list_categories_public_sql).
pub async fn list_categories_public(
    conn: &mut PgConnection,
    tenant_id: Uuid,
) -> Result<Vec<Value>, ApiError> {
    sqlx::query_scalar(list_categories_public_sql())
        .bind(tenant_id)
        .fetch_all(conn)
        .await
        .map_err(db_err_pub)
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
        table.name()
    );
    sqlx::query_scalar(sqlx::AssertSqlSafe(sql.as_str()))
        .bind(tenant_id)
        .bind(name)
        .bind(normalize_slug(slug, name))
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
