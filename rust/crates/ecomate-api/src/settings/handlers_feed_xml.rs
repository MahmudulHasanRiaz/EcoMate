//! Feed item XML building (Node mapToItemXml/stripHtml/getImages/
//! computeCustomLabels/getVariantAttributes), split for size.
use super::dto::ApiError;
use super::handlers::{SettingsState, ro};
use super::repo;
use ecomate_db::with_tenant;
use serde_json::{Value, json};
use std::collections::HashMap;
use uuid::Uuid;

pub(super) fn escape_xml(s: &str) -> String {
    s.replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace('"', "&quot;")
        .replace('\'', "&apos;")
}
pub(super) fn strip_html(s: &str, max: usize) -> String {
    // Node: remove <[^>]*>, literal \n|\r|\t -> space, collapse ws.
    let mut clean = String::new();
    let mut in_tag = false;
    let mut chars = s.chars().peekable();
    while let Some(c) = chars.next() {
        match c {
            '<' => in_tag = true,
            '>' if in_tag => in_tag = false,
            '\\' if !in_tag && matches!(chars.peek(), Some('n' | 'r' | 't')) => {
                chars.next();
                clean.push(' ');
            }
            _ if !in_tag => clean.push(c),
            _ => {}
        }
    }
    let clean = clean.split_whitespace().collect::<Vec<_>>().join(" ");
    if clean.chars().count() > max {
        // JS slice(0,max-1) UTF-16; chars divergence astral-only.
        format!("{}…", clean.chars().take(max - 1).collect::<String>())
    } else {
        clean
    }
}
pub(super) fn absolute(url: &str) -> String {
    if url.is_empty() || url.starts_with("http://") || url.starts_with("https://") {
        return url.to_string();
    }
    let base = std::env::var("STOREFRONT_URL").unwrap_or_default();
    let base = base.strip_suffix('/').unwrap_or(&base);
    if base.is_empty() {
        url.to_string()
    } else {
        format!("{base}{url}")
    }
}
pub(super) fn images(product: &Value, variant: Option<&Value>) -> (String, Vec<String>) {
    let arr = |v: &Value| -> Vec<String> {
        v.as_array()
            .map(|a| {
                a.iter()
                    .filter_map(|x| x.as_str().map(str::to_string))
                    .collect()
            })
            .unwrap_or_default()
    };
    let mut all = Vec::new();
    if let Some(v) = variant {
        all.extend(arr(&v["images"]));
    }
    all.extend(arr(&product["images"]));
    let mut unique: Vec<String> = Vec::new();
    for u in all.into_iter().filter(|u| !u.is_empty()) {
        if !unique.contains(&u) {
            unique.push(u);
        }
    }
    if let Some(vi) = variant
        .and_then(|v| v["image"].as_str())
        .filter(|x| !x.is_empty())
        && !unique.iter().any(|u| u == vi)
    {
        unique.insert(0, vi.to_string());
    }
    let abs: Vec<String> = unique.iter().map(|u| absolute(u)).collect();
    (
        abs.first().cloned().unwrap_or_default(),
        abs.into_iter().skip(1).collect(),
    )
}
pub(super) struct Config {
    pub(super) id: String,
    pub(super) platform: String,
    pub(super) exclude_oos: bool,
    pub(super) min_price: Option<String>,
    pub(super) google_cat: Option<String>,
}
const PRODUCT_JSON: &str = r#"jsonb_build_object(
 'id',p.id,'name',p.name,'slug',p.slug,'type',p.type,'description',p.description,
 'shortDesc',p."shortDesc",'basePrice',p."basePrice"::text,'salePrice',p."salePrice"::text,
 'sku',p.sku,'images',p.images,'availabilityMode',p."availabilityMode",
 'managedStockQuantity',p."stock",'reservedStock',p."reservedStock",
 'brand',(SELECT jsonb_build_object('name',b.name) FROM "Brand" b
          WHERE b.tenant_id = $1::uuid AND b.id = p."brandId"),
 'productCategories',COALESCE((SELECT jsonb_agg(x) FROM (SELECT jsonb_build_object(
     'category',jsonb_build_object('name',c.name)) AS x
     FROM "ProductCategory" pc JOIN "Category" c ON c.id = pc."categoryId"
     WHERE pc.tenant_id = $1::uuid AND c.tenant_id = $1::uuid AND pc."productId" = p.id
     ORDER BY pc."categoryId" ASC LIMIT 1) s),'[]'::jsonb),
 'variants',COALESCE((SELECT jsonb_agg(v ORDER BY v->>'id') FROM (SELECT jsonb_build_object(
     'id',pv.id,'sku',pv.sku,'price',pv.price::text,'salePrice',pv."salePrice"::text,
     'managedStockQuantity',pv."stock",'reservedStock',pv."reservedStock",
     'image',pv.image,'images',pv.images,
     'attributeValues',COALESCE((SELECT jsonb_agg(av ORDER BY ord) FROM (
        SELECT jsonb_build_object('attributeValue',jsonb_build_object(
          'value',avv.value,'attribute',jsonb_build_object('name',a.name))) AS av,
          pvav.id AS ord
        FROM "ProductVariantAttributeValue" pvav
        JOIN "AttributeValue" avv ON avv.id = pvav."attributeValueId"
        JOIN "Attribute" a ON a.id = avv."attributeId"
        WHERE pvav.tenant_id = $1::uuid AND avv.tenant_id = $1::uuid
          AND a.tenant_id = $1::uuid AND pvav."variantId" = pv.id) avs),'[]'::jsonb)) AS v
     FROM "ProductVariant" pv
     WHERE pv.tenant_id = $1::uuid AND pv."productId" = p.id AND pv."isActive" = true) vs),
   '[]'::jsonb))"#;

pub(super) async fn in_stock_ids(s: &SettingsState, t: Uuid) -> Result<Vec<String>, ApiError> {
    with_tenant(&s.db, t, ro(), |conn| {
        Box::pin(async move {
            let r: Vec<(String,)> = sqlx::query_as(
                r#"SELECT p.id FROM "Product" p
                   WHERE p.tenant_id = $1::uuid AND (p."availabilityMode" = 'ALWAYS_IN_STOCK'
                    OR (p."availabilityMode" = 'MANAGED_STOCK' AND p.type <> 'variable'
                        AND p."stock" - p."reservedStock" > 0)
                    OR (p."availabilityMode" = 'MANAGED_STOCK' AND p.type = 'variable'
                        AND EXISTS (SELECT 1 FROM "ProductVariant" v
                          WHERE v.tenant_id = $1::uuid AND v."productId" = p.id
                            AND v."isActive" = true AND v."stock" - v."reservedStock" > 0))
                    OR (p."availabilityMode" = 'INVENTORY_CONTROLLED' AND p.type <> 'variable'
                        AND EXISTS (SELECT 1 FROM "PhysicalInventory" pi
                          WHERE pi.tenant_id = $1::uuid AND pi."productId" = p.id
                            AND pi."variantId" IS NULL
                            AND pi."quantity" - pi."reservedQuantity" > 0))
                    OR (p."availabilityMode" = 'INVENTORY_CONTROLLED' AND p.type = 'variable'
                        AND EXISTS (SELECT 1 FROM "PhysicalInventory" pi
                          JOIN "ProductVariant" v ON v.id = pi."variantId"
                          WHERE pi.tenant_id = $1::uuid AND v.tenant_id = $1::uuid
                            AND pi."productId" = p.id AND v."isActive" = true
                            AND pi."quantity" - pi."reservedQuantity" > 0)))"#,
            )
            .bind(t)
            .fetch_all(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            Ok::<_, ApiError>(r.into_iter().map(|x| x.0).collect())
        })
    })
    .await
}
/// Phase 4/8 gap: per-EcoMate-Website feed presentation.
/// Website scope swaps only the product-level price fragments
/// for the override-aware expressions (catalog parity:
/// sale = sale_override, else NULL when a price override is
/// set so the tenant sale price never undercuts it, else the
/// tenant salePrice; base = price_override else basePrice).
/// Variant prices stay tenant prices (schema limit, as catalog).
fn product_json(website: bool) -> String {
    if !website {
        return PRODUCT_JSON.to_string();
    }
    PRODUCT_JSON
        .replace(
            "'basePrice',p.\"basePrice\"::text",
            "'basePrice',COALESCE(wo.price_override, p.\"basePrice\")::text",
        )
        .replace(
            "'salePrice',p.\"salePrice\"::text",
            "'salePrice',(CASE WHEN wo.sale_price_override IS NOT NULL \
                           THEN wo.sale_price_override \
                           WHEN wo.price_override IS NOT NULL THEN NULL \
                           ELSE p.\"salePrice\" END)::text",
        )
}

/// Feed chunk SQL. Dark (no website) is the legacy query and
/// never names ProductWebsiteOverride (pre-Phase-1-DDL safe);
/// website scope joins the override, excludes hidden products
/// and applies minPrice to the effective override price.
fn product_chunk_sql(website: bool) -> String {
    if !website {
        return format!(
            r#"SELECT {} FROM "Product" p
           WHERE p.tenant_id = $1::uuid AND p."isActive" = true
             AND ($2::text[] IS NULL OR p.id = ANY($2::text[]))
             AND ($3::numeric IS NULL OR p."basePrice" >= $3::numeric)
             AND ($4::text IS NULL OR p.id > $4)
           ORDER BY p.id ASC LIMIT $5"#,
            product_json(false)
        );
    }
    format!(
        r#"SELECT {} FROM "Product" p
           LEFT JOIN "ProductWebsiteOverride" wo
             ON wo.tenant_id = p.tenant_id AND wo.website_id = $6::uuid
            AND wo.product_id = p.id
           WHERE p.tenant_id = $1::uuid AND p."isActive" = true
             AND COALESCE(wo.hidden, false) = false
             AND ($2::text[] IS NULL OR p.id = ANY($2::text[]))
             AND ($3::numeric IS NULL OR COALESCE(wo.sale_price_override, wo.price_override, p."basePrice") >= $3::numeric)
             AND ($4::text IS NULL OR p.id > $4)
           ORDER BY p.id ASC LIMIT $5"#,
        product_json(true)
    )
}

pub(super) async fn product_chunk(
    s: &SettingsState,
    t: Uuid,
    cfg: &Config,
    ids: &Option<Vec<String>>,
    take: i64,
    after: Option<&str>,
    website: Option<Uuid>,
) -> Result<Vec<Value>, ApiError> {
    let sql = product_chunk_sql(website.is_some());
    let min = cfg.min_price.clone();
    let after = after.map(str::to_string);
    let ids = ids.clone();
    with_tenant(&s.db, t, ro(), |conn| {
        Box::pin(async move {
            let mut q = sqlx::query_as(sqlx::AssertSqlSafe(sql.as_str()))
                .bind(t)
                .bind(&ids)
                .bind(&min)
                .bind(&after)
                .bind(take);
            if let Some(w) = website {
                q = q.bind(w);
            }
            let r: Vec<(Value,)> = q.fetch_all(&mut *conn).await.map_err(repo::db_err)?;
            Ok::<_, ApiError>(r.into_iter().map(|x| x.0).collect())
        })
    })
    .await
}
/// Node enrichProductsWithStock: sets _availableStock (null =
/// always in stock) on products + variants.
pub(super) async fn enrich(
    s: &SettingsState,
    t: Uuid,
    products: &mut [Value],
) -> Result<(), ApiError> {
    let mut product_ids: Vec<String> = Vec::new();
    let mut variant_ids: Vec<String> = Vec::new();
    for p in products.iter() {
        if p["availabilityMode"] != "INVENTORY_CONTROLLED" {
            continue;
        }
        let variants = p["variants"].as_array().cloned().unwrap_or_default();
        if p["type"] == "variable" && !variants.is_empty() {
            variant_ids.extend(
                variants
                    .iter()
                    .filter_map(|v| v["id"].as_str().map(str::to_string)),
            );
        } else if let Some(id) = p["id"].as_str() {
            product_ids.push(id.into());
        }
    }
    let mut by_product: HashMap<String, i64> = HashMap::new();
    let mut by_variant: HashMap<String, i64> = HashMap::new();
    if !product_ids.is_empty() || !variant_ids.is_empty() {
        let rows: Vec<(String, Option<String>, String, String)> =
            with_tenant(&s.db, t, ro(), |conn| {
                Box::pin(async move {
                    let r = sqlx::query_as(
                        r#"SELECT "productId", "variantId", sum(quantity)::text,
                                  sum("reservedQuantity")::text
                           FROM "PhysicalInventory" WHERE tenant_id = $1::uuid
                             AND (("productId" = ANY($2::text[]) AND "variantId" IS NULL)
                                  OR "variantId" = ANY($3::text[]))
                           GROUP BY "productId", "variantId""#,
                    )
                    .bind(t)
                    .bind(&product_ids)
                    .bind(&variant_ids)
                    .fetch_all(&mut *conn)
                    .await
                    .map_err(repo::db_err)?;
                    Ok::<_, ApiError>(r)
                })
            })
            .await?;
        for (pid, vid, qty, reserved) in rows {
            let avail = qty.parse::<i64>().unwrap_or(0) - reserved.parse::<i64>().unwrap_or(0);
            if let Some(v) = vid {
                by_variant.insert(v, avail);
            } else {
                by_product.insert(pid, avail);
            }
        }
    }
    let managed = |v: &Value| {
        v["managedStockQuantity"].as_i64().unwrap_or(0) - v["reservedStock"].as_i64().unwrap_or(0)
    };
    for p in products.iter_mut() {
        let mode = p["availabilityMode"].as_str().unwrap_or("").to_string();
        let variable = p["type"] == "variable";
        let variants = p["variants"].as_array().cloned().unwrap_or_default();
        let stock: Option<i64> = match mode.as_str() {
            "ALWAYS_IN_STOCK" => None,
            "ALWAYS_OUT_OF_STOCK" => Some(0),
            "INVENTORY_CONTROLLED" => Some(if variable {
                variants
                    .iter()
                    .map(|v| {
                        by_variant
                            .get(v["id"].as_str().unwrap_or(""))
                            .copied()
                            .unwrap_or(0)
                    })
                    .sum()
            } else {
                by_product
                    .get(p["id"].as_str().unwrap_or(""))
                    .copied()
                    .unwrap_or(0)
            }),
            _ => Some(if variable {
                variants.iter().map(&managed).sum()
            } else {
                managed(p)
            }),
        };
        p["_availableStock"] = stock.map_or(Value::Null, |v| json!(v));
        if let Some(vs) = p["variants"].as_array_mut() {
            for v in vs.iter_mut() {
                let vs_stock: Option<i64> = match mode.as_str() {
                    "ALWAYS_IN_STOCK" => None,
                    "ALWAYS_OUT_OF_STOCK" => Some(0),
                    "INVENTORY_CONTROLLED" => Some(
                        by_variant
                            .get(v["id"].as_str().unwrap_or(""))
                            .copied()
                            .unwrap_or(0),
                    ),
                    _ => Some(managed(v)),
                };
                v["_availableStock"] = vs_stock.map_or(Value::Null, |x| json!(x));
            }
        }
    }
    Ok(())
}
pub(super) fn availability(v: &Value) -> &'static str {
    if v["_availableStock"].is_null() || v["_availableStock"].as_i64().unwrap_or(0) > 0 {
        "in stock"
    } else {
        "out of stock"
    }
}
pub(super) fn custom_labels(p: &Value) -> Vec<String> {
    let cat = p["productCategories"][0]["category"]["name"]
        .as_str()
        .unwrap_or("");
    let sale = p["salePrice"].as_str().filter(|x| !x.is_empty());
    let brand = p["brand"]["name"].as_str().filter(|x| !x.is_empty());
    let stock = &p["_availableStock"];
    let mut labels = vec![
        cat.to_string(),
        brand.map_or("No Brand".into(), str::to_string),
        if sale.is_some() {
            "Sale".into()
        } else {
            "Full Price".into()
        },
        if stock.is_null() || stock.as_i64().unwrap_or(0) > 20 {
            "In Stock".into()
        } else if stock.as_i64().unwrap_or(0) > 0 {
            "Low Stock".into()
        } else {
            "Out of Stock".into()
        },
        String::new(),
    ];
    if let Some(sale) = sale {
        let base: f64 = p["basePrice"]
            .as_str()
            .unwrap_or("0")
            .parse()
            .unwrap_or(0.0);
        if base > 0.0 {
            let disc = ((1.0 - sale.parse::<f64>().unwrap_or(0.0) / base) * 100.0).round();
            labels[4] = if disc >= 50.0 {
                "50%+ Off".into()
            } else if disc >= 20.0 {
                "20-49% Off".into()
            } else {
                "Under 20% Off".into()
            };
        }
    }
    labels
}
pub(super) fn variant_attrs(v: &Value) -> HashMap<&'static str, String> {
    let mut out = HashMap::new();
    for av in v["attributeValues"].as_array().into_iter().flatten() {
        let name = av["attributeValue"]["attribute"]["name"]
            .as_str()
            .unwrap_or("")
            .to_lowercase();
        let value = av["attributeValue"]["value"].as_str().unwrap_or("");
        if value.is_empty() {
            continue;
        }
        let key = match name.as_str() {
            "color" => "color",
            "size" => "size",
            "gender" => "gender",
            "material" => "material",
            "pattern" => "pattern",
            _ => continue,
        };
        out.insert(key, value.to_string());
    }
    out
}
pub(super) struct Item {
    pub(super) id: String,
    pub(super) title: String,
    pub(super) description: String,
    pub(super) link: String,
    pub(super) image: String,
    pub(super) additional: Vec<String>,
    pub(super) availability: &'static str,
    pub(super) price: String,
    pub(super) sale_price: Option<String>,
    pub(super) brand: String,
    pub(super) product_type: Option<String>,
    pub(super) attrs: HashMap<&'static str, String>,
    pub(super) labels: Vec<String>,
    pub(super) group: Option<String>,
}
pub(super) fn build_items(
    products: &[Value],
    cfg: &Config,
    store_name: &str,
    base_url: Option<&str>,
) -> Vec<Item> {
    // Per-website feed: item links point at that website's
    // canonical host; dark/tenant feed keeps the legacy env base.
    let base = base_url.map(str::to_string).unwrap_or_else(|| {
        std::env::var("STOREFRONT_URL").unwrap_or_else(|_| "https://yourstore.com".into())
    });
    let mut out = Vec::new();
    for p in products {
        let variants = p["variants"].as_array().cloned().unwrap_or_default();
        let has_variants = p["type"] == "variable" && !variants.is_empty();
        let desc_raw = p["shortDesc"]
            .as_str()
            .filter(|x| !x.is_empty())
            .or_else(|| p["description"].as_str())
            .unwrap_or("");
        let product_type = p["productCategories"][0]["category"]["name"]
            .as_str()
            .map(str::to_string);
        let labels = custom_labels(p);
        let brand = p["brand"]["name"]
            .as_str()
            .filter(|x| !x.is_empty())
            .unwrap_or(store_name)
            .to_string();
        let slug = p["slug"].as_str().unwrap_or("");
        if has_variants {
            for v in &variants {
                let (image, additional) = images(p, Some(v));
                let sku = v["sku"].as_str().filter(|x| !x.is_empty());
                out.push(Item {
                    id: sku.map(str::to_string).unwrap_or_else(|| {
                        format!(
                            "{}-{}",
                            p["sku"].as_str().unwrap_or(""),
                            v["id"].as_str().unwrap_or("")
                        )
                    }),
                    title: strip_html(
                        &format!(
                            "{} - {}",
                            p["name"].as_str().unwrap_or(""),
                            v["sku"].as_str().unwrap_or("")
                        ),
                        150,
                    ),
                    description: strip_html(desc_raw, 5000),
                    link: format!(
                        "{base}/products/{slug}?variant={}",
                        v["id"].as_str().unwrap_or("")
                    ),
                    image,
                    additional,
                    availability: availability(v),
                    price: v["price"]
                        .as_str()
                        .filter(|x| !x.is_empty())
                        .or_else(|| p["basePrice"].as_str())
                        .unwrap_or("")
                        .into(),
                    sale_price: v["salePrice"]
                        .as_str()
                        .filter(|x| !x.is_empty())
                        .or_else(|| p["salePrice"].as_str().filter(|x| !x.is_empty()))
                        .map(str::to_string),
                    brand: brand.clone(),
                    product_type: product_type.clone(),
                    attrs: variant_attrs(v),
                    labels: labels.clone(),
                    group: p["id"].as_str().map(str::to_string),
                });
            }
        } else {
            let (image, additional) = images(p, None);
            out.push(Item {
                id: p["sku"]
                    .as_str()
                    .filter(|x| !x.is_empty())
                    .or_else(|| p["id"].as_str())
                    .unwrap_or("")
                    .into(),
                title: strip_html(p["name"].as_str().unwrap_or(""), 150),
                description: strip_html(desc_raw, 5000),
                link: format!("{base}/products/{slug}"),
                image,
                additional,
                availability: availability(p),
                price: p["basePrice"].as_str().unwrap_or("").into(),
                sale_price: p["salePrice"]
                    .as_str()
                    .filter(|x| !x.is_empty())
                    .map(str::to_string),
                brand,
                product_type,
                attrs: HashMap::new(),
                labels,
                group: None,
            });
        }
        let _ = cfg;
    }
    out
}
pub(super) fn item_xml(item: &Item, cfg: &Config) -> String {
    let e = escape_xml;
    let mut xml = format!(
        "    <item>\n      <g:id>{}</g:id>\n      <g:title>{}</g:title>\n      <g:description>{}</g:description>\n      <g:link>{}</g:link>\n      <g:image_link>{}</g:image_link>\n",
        e(&item.id),
        e(&item.title),
        e(&item.description),
        e(&item.link),
        e(&item.image)
    );
    for url in &item.additional {
        xml += &format!(
            "      <g:additional_image_link>{}</g:additional_image_link>\n",
            e(url)
        );
    }
    xml += &format!(
        "      <g:availability>{}</g:availability>\n      <g:price>{} BDT</g:price>\n",
        item.availability,
        e(&item.price)
    );
    if let Some(sale) = &item.sale_price {
        xml += &format!("      <g:sale_price>{} BDT</g:sale_price>\n", e(sale));
    }
    if let Some(cat) = &cfg.google_cat {
        xml += &format!(
            "      <g:google_product_category>{}</g:google_product_category>\n",
            e(cat)
        );
    }
    if let Some(pt) = &item.product_type {
        xml += &format!("      <g:product_type>{}</g:product_type>\n", e(pt));
    }
    xml += &format!("      <g:brand>{}</g:brand>\n", e(&item.brand));
    for key in ["color", "size", "gender", "material", "pattern"] {
        if let Some(v) = item.attrs.get(key) {
            xml += &format!("      <g:{key}>{}</g:{key}>\n", e(v));
        }
    }
    xml += "      <g:condition>new</g:condition>\n";
    for (i, label) in item.labels.iter().take(5).enumerate() {
        if !label.is_empty() {
            xml += &format!(
                "      <g:custom_label_{i}>{}</g:custom_label_{i}>\n",
                e(label)
            );
        }
    }
    if let Some(g) = &item.group {
        xml += &format!("      <g:item_group_id>{}</g:item_group_id>\n", e(g));
    }
    xml += "    </item>\n";
    xml
}

#[cfg(test)]
mod feed_website_sql_tests {
    use super::{product_chunk_sql, product_json};

    #[test]
    fn dark_feed_sql_never_names_override() {
        let sql = product_chunk_sql(false);
        assert!(!sql.contains("ProductWebsiteOverride"), "{sql}");
        assert!(sql.contains("p.\"basePrice\" >= $3::numeric"));
        assert_eq!(product_json(false).matches("wo.").count(), 0);
    }

    #[test]
    fn website_feed_sql_hides_and_overrides_price() {
        let sql = product_chunk_sql(true);
        assert!(
            sql.contains("LEFT JOIN \"ProductWebsiteOverride\" wo"),
            "{sql}"
        );
        assert!(sql.contains("wo.website_id = $6::uuid"), "{sql}");
        assert!(sql.contains("COALESCE(wo.hidden, false) = false"), "{sql}");
        assert!(sql.contains("COALESCE(wo.price_override"), "{sql}");
        assert!(sql.contains("wo.sale_price_override"), "{sql}");
        // Tenant sale price must not leak beside a price override.
        assert!(
            sql.contains("WHEN wo.price_override IS NOT NULL THEN NULL"),
            "{sql}"
        );
    }
}
