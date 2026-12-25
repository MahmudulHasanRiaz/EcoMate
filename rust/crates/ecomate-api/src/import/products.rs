//! Node ImportService.importFromCsv (WooCommerce product CSV):
//! SKU synthesis, parent/variation grouping, preloaded caches,
//! create/update with unchanged detection, variations, categories /
//! tags / brands / attributes, image ingest, INVENTORY_CONTROLLED
//! physical re-levelling, parent-price fallback, effective-price
//! sync, cache invalidation. Dry-run validates parse + grouping
//! only and writes nothing (Node semantics).
use super::csv::{CsvRow, parse_csv};
use super::dto::{Ctx, Fail, SResult, dec, js_parse_float, js_parse_int, slugify};
use super::media;
use serde_json::{Value, json};
use std::collections::{HashMap, HashSet};
use uuid::Uuid;

#[derive(Default)]
struct Summary {
    products_created: i64,
    products_updated: i64,
    products_skipped: i64,
    categories_created: i64,
    categories_reused: i64,
    tags_created: i64,
    tags_reused: i64,
    attributes_imported: i64,
    variants_imported: i64,
    images_downloaded: i64,
    images_imported: i64,
    images_reused: i64,
    images_failed: i64,
    errors: i64,
}
impl Summary {
    fn to_json(&self) -> Value {
        json!({
            "productsCreated": self.products_created,
            "productsUpdated": self.products_updated,
            "productsSkipped": self.products_skipped,
            "categoriesCreated": self.categories_created,
            "categoriesReused": self.categories_reused,
            "tagsCreated": self.tags_created,
            "tagsReused": self.tags_reused,
            "attributesImported": self.attributes_imported,
            "variantsImported": self.variants_imported,
            "imagesDownloaded": self.images_downloaded,
            "imagesImported": self.images_imported,
            "imagesReused": self.images_reused,
            "imagesFailed": self.images_failed,
            "errors": self.errors,
        })
    }
}

struct Row {
    row_number: i64,
    data: CsvRow,
}
impl Row {
    fn get(&self, key: &str) -> Option<&str> {
        self.data.get(key)
    }
    fn sku(&self) -> String {
        self.get("SKU").unwrap_or_default().trim().to_string()
    }
    fn row_type(&self) -> String {
        self.get("Type")
            .unwrap_or("simple")
            .to_lowercase()
            .trim()
            .to_string()
    }
    fn is_variation(&self) -> bool {
        self.row_type().contains("variation")
    }
}

fn err_entry(row_number: i64, sku: &str, error_type: &str, message: &str) -> Value {
    json!({
        "rowNumber": row_number, "sku": sku,
        "errorType": error_type, "message": message,
    })
}

/// Node parsePrice: strip [^0-9.-], parseFloat.
fn parse_price(val: Option<&str>) -> Option<f64> {
    let val = val?;
    if val.trim().is_empty() {
        return None;
    }
    let cleaned: String = val
        .trim()
        .chars()
        .filter(|c| c.is_ascii_digit() || *c == '.' || *c == '-')
        .collect();
    js_parse_float(&cleaned)
}

/// Node parseInt (import service): strip [^0-9-], parseInt.
fn parse_int(val: Option<&str>) -> Option<i64> {
    let val = val?;
    if val.trim().is_empty() {
        return None;
    }
    let cleaned: String = val
        .trim()
        .chars()
        .filter(|c| c.is_ascii_digit() || *c == '-')
        .collect();
    js_parse_int(&cleaned)
}

struct Attr {
    name: String,
    values: Vec<String>,
}
struct ResolvedAttr {
    name: String,
    values: Vec<(String, String)>, // (id, value)
}

fn extract_attributes(data: &CsvRow) -> Vec<Attr> {
    let mut attrs = Vec::new();
    for i in 1..=20 {
        let Some(name) = data.get(&format!("Attribute {i} name")) else {
            continue;
        };
        let name = name.trim();
        if name.is_empty() {
            continue;
        }
        let values: Vec<String> = data
            .get(&format!("Attribute {i} value(s)"))
            .unwrap_or_default()
            .split([',', '|'])
            .map(|v| v.trim().to_string())
            .filter(|v| !v.is_empty())
            .collect();
        if values.is_empty() {
            continue;
        }
        attrs.push(Attr {
            name: name.to_string(),
            values,
        });
    }
    attrs
}

fn extract_variation_attributes(data: &CsvRow) -> Vec<Attr> {
    let mut attrs = Vec::new();
    for i in 1..=5 {
        let name = data.get(&format!("Attribute {i} name")).map(str::trim);
        let value = data
            .get(&format!("Attribute {i} value(s)"))
            .filter(|v| !v.is_empty())
            .or_else(|| data.get(&format!("Attribute {i} value")))
            .map(str::trim);
        let (Some(name), Some(value)) = (name, value) else {
            continue;
        };
        if name.is_empty() || value.is_empty() {
            continue;
        }
        let values: Vec<String> = value
            .split([',', '|'])
            .map(|v| v.trim().to_string())
            .filter(|v| !v.is_empty())
            .collect();
        attrs.push(Attr {
            name: name.to_string(),
            values,
        });
    }
    attrs
}

fn random_suffix() -> String {
    // Math.random().toString(36).substr(2,5).toUpperCase()
    Uuid::new_v4()
        .simple()
        .to_string()
        .chars()
        .take(5)
        .collect::<String>()
        .to_uppercase()
}

/// JS object key order for group entries: canonical array-index
/// keys ascending first, then insertion order.
fn js_key_order(keys: &[String]) -> Vec<String> {
    let is_index = |k: &str| -> Option<u64> {
        if k.is_empty() || !k.bytes().all(|b| b.is_ascii_digit()) {
            return None;
        }
        if k.len() > 1 && k.starts_with('0') {
            return None;
        }
        k.parse::<u64>().ok().filter(|n| *n < 4_294_967_295)
    };
    let mut indexed: Vec<(u64, String)> = Vec::new();
    let mut rest: Vec<String> = Vec::new();
    for k in keys {
        match is_index(k) {
            Some(n) => indexed.push((n, k.clone())),
            None => rest.push(k.clone()),
        }
    }
    indexed.sort_by_key(|(n, _)| *n);
    indexed.into_iter().map(|(_, k)| k).chain(rest).collect()
}

fn group_by_parent(rows: Vec<Row>) -> Vec<(String, Vec<Row>)> {
    let mut id_to_sku: HashMap<String, String> = HashMap::new();
    for row in &rows {
        if let Some(id) = row.get("ID").map(str::trim).filter(|s| !s.is_empty()) {
            id_to_sku.insert(id.to_string(), row.sku());
        }
    }
    let mut order: Vec<String> = Vec::new();
    let mut groups: HashMap<String, Vec<Row>> = HashMap::new();
    for row in rows {
        let parent_val = row.get("Parent").map(str::trim).unwrap_or_default();
        let key = if row.is_variation() && !parent_val.is_empty() {
            if parent_val.len() > 3 && parent_val[..3].eq_ignore_ascii_case("id:") {
                let clean = parent_val[3..].trim();
                id_to_sku
                    .get(clean)
                    .cloned()
                    .unwrap_or_else(|| clean.to_string())
            } else {
                parent_val.to_string()
            }
        } else {
            row.sku()
        };
        if !groups.contains_key(&key) {
            order.push(key.clone());
        }
        groups.entry(key).or_default().push(row);
    }
    js_key_order(&order)
        .into_iter()
        .filter_map(|k| groups.remove(&k).map(|g| (k, g)))
        .collect()
}

struct CachedAttribute {
    id: String,
    values: HashMap<String, String>,
}

#[derive(Default)]
struct Caches {
    category_by_path: HashMap<String, String>,
    tag: HashMap<String, String>,
    brand: HashMap<String, String>,
    attribute: HashMap<String, CachedAttribute>,
    media: HashMap<String, String>,
    product: HashMap<String, String>,
    product_mode: HashMap<String, String>,
    variant: HashMap<String, String>,
    slugs: HashSet<String>,
    sort_order: i64,
}

pub(super) async fn import_from_csv(
    ctx: &Ctx,
    csv_content: &str,
    mode: &str,
    dry_run: bool,
    on_progress: &(dyn Fn(i64) + Send + Sync),
) -> SResult<(Value, Value)> {
    let parsed = parse_csv(csv_content);
    if let Some(e) = parsed.critical_error() {
        return Err(Fail(format!("CSV parse error: {}", e.message)));
    }
    for e in parsed
        .errors
        .iter()
        .filter(|e| e.code == "TooFewFields" || e.code == "TooManyFields")
    {
        tracing::warn!(row = ?e.row, "CSV non-critical warning: {}", e.message);
    }
    tracing::info!(
        "CSV headers ({}): {}",
        parsed.headers.len(),
        parsed.headers.join(", ")
    );

    // id:/sku -> parent SKU map for variation SKU synthesis.
    let mut id_to_parent_sku: HashMap<String, String> = HashMap::new();
    for data in &parsed.rows {
        let id = data.get("ID").map(str::trim).filter(|s| !s.is_empty());
        let sku = data.get("SKU").map(str::trim).filter(|s| !s.is_empty());
        let ty = data
            .get("Type")
            .unwrap_or("simple")
            .to_lowercase()
            .trim()
            .to_string();
        if !ty.contains("variation")
            && let Some(id) = id
        {
            let resolved = sku
                .map(str::to_string)
                .unwrap_or_else(|| format!("WOO-ID-{id}"));
            id_to_parent_sku.insert(format!("id:{id}"), resolved.clone());
            if let Some(sku) = sku {
                id_to_parent_sku.insert(sku.to_string(), resolved);
            }
        }
    }
    let get_parent_sku = |parent_val: Option<&str>| -> Option<String> {
        let clean = parent_val?.trim();
        if clean.len() >= 3 && clean[..3].eq_ignore_ascii_case("id:") {
            let key = format!("id:{}", clean[3..].trim());
            return id_to_parent_sku.get(&key).cloned();
        }
        Some(
            id_to_parent_sku
                .get(clean)
                .cloned()
                .unwrap_or_else(|| clean.to_string()),
        )
    };

    let mut rows: Vec<Row> = Vec::new();
    for (i, mut data) in parsed.rows.into_iter().enumerate() {
        let sku = data.get("SKU").map(str::trim).filter(|s| !s.is_empty());
        let ty = data
            .get("Type")
            .unwrap_or("simple")
            .to_lowercase()
            .trim()
            .to_string();
        let is_variation = ty.contains("variation");
        match sku {
            Some(s) => data.set("SKU", s.to_string()),
            None if !is_variation => {
                if let Some(id) = data.get("ID").map(str::trim).filter(|s| !s.is_empty()) {
                    data.set("SKU", format!("WOO-ID-{id}"));
                }
            }
            None => {
                let id = data
                    .get("ID")
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(str::to_string);
                if let Some(parent_sku) = get_parent_sku(data.get("Parent")) {
                    let suffix = extract_variation_attributes(&data)
                        .iter()
                        .flat_map(|a| a.values.iter().cloned())
                        .collect::<Vec<_>>()
                        .join("-");
                    if !suffix.is_empty() {
                        let cleaned = suffix
                            .split_whitespace()
                            .collect::<Vec<_>>()
                            .join("-")
                            .replace('/', "_")
                            .to_uppercase();
                        // Node: replace(/\s+/g,'-') keeps single spaces
                        // between words only when already single; the
                        // split/join above matches for CSV values.
                        data.set("SKU", format!("{parent_sku}-{cleaned}"));
                    } else {
                        data.set(
                            "SKU",
                            format!("{parent_sku}-VAR-{}", id.unwrap_or_else(random_suffix)),
                        );
                    }
                } else {
                    data.set(
                        "SKU",
                        format!("WOO-VAR-{}", id.unwrap_or_else(random_suffix)),
                    );
                }
            }
        }
        if data
            .get("SKU")
            .map(str::trim)
            .is_some_and(|s| !s.is_empty())
        {
            rows.push(Row {
                row_number: i as i64 + 2,
                data,
            });
        }
    }
    if rows.is_empty() {
        return Err(Fail::from("No rows with SKU or ID found in CSV"));
    }

    let mut summary = Summary::default();
    let mut errors: Vec<Value> = Vec::new();
    let groups = group_by_parent(rows);
    tracing::info!("Grouped into {} group(s)", groups.len());

    if dry_run {
        return Ok((summary.to_json(), json!(errors)));
    }

    let mut caches = preload(ctx).await?;
    let ic_warehouse = resolve_import_warehouse(ctx, &groups, &caches.product_mode).await?;

    let mut processed = 0i64;
    for (group_key, group) in &groups {
        if group_key.is_empty() {
            continue;
        }
        let has_parent = group.iter().any(|r| !r.is_variation());
        if !has_parent && !caches.product.contains_key(group_key) {
            tracing::warn!("Skipping group {group_key}: only variations, no parent in CSV or DB");
            errors.push(err_entry(
                group[0].row_number,
                group_key,
                "ORPHAN_VARIATIONS",
                "Skipped orphan variations because no parent product exists.",
            ));
            summary.errors += 1;
            continue;
        }
        if let Err(e) = process_group(
            ctx,
            group_key,
            group,
            mode,
            &mut summary,
            &mut errors,
            &mut caches,
            ic_warehouse.as_deref(),
        )
        .await
        {
            tracing::error!(group = group_key, error = %e.0, "Group processing failed");
            let suffix = if std::env::var("NODE_ENV").as_deref() == Ok("development") {
                " (see server logs)"
            } else {
                ""
            };
            errors.push(err_entry(
                group[0].row_number,
                group_key,
                "GROUP_PROCESSING_FAILED",
                &format!("{}{suffix}", e.0),
            ));
            summary.errors += 1;
        }
        processed += 1;
        on_progress(processed);
        tokio::time::sleep(std::time::Duration::from_millis(5)).await;
    }

    summary.images_downloaded = summary.images_imported + summary.images_reused;
    invalidate_caches(ctx.tenant).await;
    Ok((summary.to_json(), json!(errors)))
}

/// Node cache.invalidateByPrefix('categories:') + ('product:') —
/// never throws there; best-effort namespace bump here.
async fn invalidate_caches(tenant: Uuid) {
    let cache = tokio::time::timeout(
        std::time::Duration::from_secs(3),
        ecomate_cache::Cache::from_env(),
    )
    .await;
    match cache {
        Ok(Ok(cache)) => {
            for ns in ["categories", "product"] {
                if let Err(e) = cache
                    .invalidate_tenant_namespace(&tenant.to_string(), ns)
                    .await
                {
                    tracing::warn!(namespace = ns, error = %e, "cache invalidation failed");
                }
            }
        }
        Ok(Err(e)) => tracing::warn!(error = %e, "cache unavailable for invalidation"),
        Err(_) => tracing::warn!("cache connect timed out for invalidation"),
    }
}

async fn preload(ctx: &Ctx) -> SResult<Caches> {
    let t = ctx.tenant;
    let mut caches = Caches::default();
    // Categories + path cache.
    let categories: Vec<(String, String, Option<String>)> = ctx
        .run(|conn| {
            Box::pin(async move {
                let r = sqlx::query_as(
                    r#"SELECT id, name, "parentId" FROM "Category"
                       WHERE tenant_id=$1::uuid ORDER BY "createdAt", id"#,
                )
                .bind(t)
                .fetch_all(&mut *conn)
                .await?;
                Ok(r)
            })
        })
        .await?;
    let by_id: HashMap<String, (String, Option<String>)> = categories
        .iter()
        .map(|(id, name, parent)| (id.clone(), (name.clone(), parent.clone())))
        .collect();
    for (id, _, _) in &categories {
        let mut parts: Vec<String> = Vec::new();
        let mut current = Some(id.clone());
        let mut seen = HashSet::new();
        while let Some(cid) = current {
            if !seen.insert(cid.clone()) {
                break;
            }
            match by_id.get(&cid) {
                Some((name, parent)) => {
                    parts.insert(0, name.clone());
                    current = parent.clone();
                }
                None => break,
            }
        }
        caches
            .category_by_path
            .insert(parts.join(" > "), id.clone());
    }
    let tags: Vec<(String, String)> = ctx
        .run(|conn| {
            Box::pin(async move {
                let r = sqlx::query_as(
                    r#"SELECT slug, id FROM "Tag" WHERE tenant_id=$1::uuid
                       ORDER BY "createdAt", id"#,
                )
                .bind(t)
                .fetch_all(&mut *conn)
                .await?;
                Ok(r)
            })
        })
        .await?;
    caches.tag = tags.into_iter().collect();
    let brands: Vec<(String, String)> = ctx
        .run(|conn| {
            Box::pin(async move {
                let r = sqlx::query_as(
                    r#"SELECT slug, id FROM "Brand" WHERE tenant_id=$1::uuid
                       ORDER BY "createdAt", id"#,
                )
                .bind(t)
                .fetch_all(&mut *conn)
                .await?;
                Ok(r)
            })
        })
        .await?;
    caches.brand = brands.into_iter().collect();
    let attributes: Vec<(String, String)> = ctx
        .run(|conn| {
            Box::pin(async move {
                let r = sqlx::query_as(
                    r#"SELECT id, name FROM "Attribute" WHERE tenant_id=$1::uuid
                       ORDER BY "createdAt", id"#,
                )
                .bind(t)
                .fetch_all(&mut *conn)
                .await?;
                Ok(r)
            })
        })
        .await?;
    let attr_values: Vec<(String, String, String)> = ctx
        .run(|conn| {
            Box::pin(async move {
                let r = sqlx::query_as(
                    r#"SELECT "attributeId", value, id FROM "AttributeValue"
                       WHERE tenant_id=$1::uuid ORDER BY "sortOrder", "createdAt", id"#,
                )
                .bind(t)
                .fetch_all(&mut *conn)
                .await?;
                Ok(r)
            })
        })
        .await?;
    for (id, name) in attributes {
        caches.attribute.insert(
            name.to_lowercase(),
            CachedAttribute {
                id,
                values: HashMap::new(),
            },
        );
    }
    let id_to_key: HashMap<String, String> = caches
        .attribute
        .iter()
        .map(|(k, v)| (v.id.clone(), k.clone()))
        .collect();
    for (attr_id, value, value_id) in attr_values {
        if let Some(key) = id_to_key.get(&attr_id)
            && let Some(attr) = caches.attribute.get_mut(key)
        {
            attr.values.insert(value.to_lowercase(), value_id);
        }
    }
    let media_items: Vec<(String, String)> = ctx
        .run(|conn| {
            Box::pin(async move {
                let r = sqlx::query_as(
                    r#"SELECT "sourceUrl", url FROM "Media"
                       WHERE tenant_id=$1::uuid AND "sourceUrl" IS NOT NULL
                       ORDER BY "createdAt", id"#,
                )
                .bind(t)
                .fetch_all(&mut *conn)
                .await?;
                Ok(r)
            })
        })
        .await?;
    for (source, url) in media_items {
        caches.media.insert(source.trim().to_string(), url);
    }
    #[allow(clippy::type_complexity)]
    let products: Vec<(String, Option<String>, Option<String>, Option<String>)> = ctx
        .run(|conn| {
            Box::pin(async move {
                let r = sqlx::query_as(
                    r#"SELECT id, sku, slug, "availabilityMode"::text FROM "Product"
                       WHERE tenant_id=$1::uuid ORDER BY "createdAt", id"#,
                )
                .bind(t)
                .fetch_all(&mut *conn)
                .await?;
                Ok(r)
            })
        })
        .await?;
    for (id, sku, slug, mode) in products {
        if let Some(sku) = sku {
            caches.product.insert(sku.trim().to_string(), id);
            caches.product_mode.insert(
                sku.trim().to_string(),
                mode.unwrap_or_else(|| "MANAGED_STOCK".to_string()),
            );
        }
        if let Some(slug) = slug {
            caches.slugs.insert(slug);
        }
    }
    let variants: Vec<(String, Option<String>)> = ctx
        .run(|conn| {
            Box::pin(async move {
                let r = sqlx::query_as(
                    r#"SELECT id, sku FROM "ProductVariant"
                       WHERE tenant_id=$1::uuid ORDER BY "createdAt", id"#,
                )
                .bind(t)
                .fetch_all(&mut *conn)
                .await?;
                Ok(r)
            })
        })
        .await?;
    for (id, sku) in variants {
        if let Some(sku) = sku {
            caches.variant.insert(sku.trim().to_string(), id);
        }
    }
    let max_sort: Option<i64> = ctx
        .run(|conn| {
            Box::pin(async move {
                let r = sqlx::query_scalar(
                    r#"SELECT MAX("sortOrder")::bigint FROM "Category"
                       WHERE tenant_id=$1::uuid"#,
                )
                .bind(t)
                .fetch_one(&mut *conn)
                .await?;
                Ok(r)
            })
        })
        .await?;
    caches.sort_order = max_sort.unwrap_or(0) + 1;
    Ok(caches)
}

/// Node resolveImportWarehouse: only an existing
/// INVENTORY_CONTROLLED group with CSV stock > 0 needs one, and
/// only when Inventory Management is on; missing warehouse then
/// fails the whole import before any row is written.
async fn resolve_import_warehouse(
    ctx: &Ctx,
    groups: &[(String, Vec<Row>)],
    product_mode: &HashMap<String, String>,
) -> SResult<Option<String>> {
    let has_ic_units = groups.iter().any(|(parent_sku, rows)| {
        product_mode.get(parent_sku).map(String::as_str) == Some("INVENTORY_CONTROLLED")
            && rows
                .iter()
                .any(|r| parse_int(r.get("Stock")).unwrap_or(0) > 0)
    });
    if !has_ic_units {
        return Ok(None);
    }
    let t = ctx.tenant;
    let setting: Option<(String,)> = ctx
        .run(|conn| {
            Box::pin(async move {
                let r = sqlx::query_as(
                    r#"SELECT value FROM "SystemSetting"
                       WHERE tenant_id=$1::uuid AND key='inventory_enabled' LIMIT 1"#,
                )
                .bind(t)
                .fetch_optional(&mut *conn)
                .await?;
                Ok(r)
            })
        })
        .await?;
    if setting.map(|(v,)| v).as_deref() != Some("true") {
        return Ok(None);
    }
    for main_only in [true, false] {
        let warehouse: Option<(String,)> = ctx
            .run(|conn| {
                Box::pin(async move {
                    let r = sqlx::query_as(
                        r#"SELECT id FROM "Warehouse"
                           WHERE tenant_id=$1::uuid AND "isActive"=true
                             AND (NOT $2 OR type='main'::"WarehouseType")
                           ORDER BY "createdAt" ASC LIMIT 1"#,
                    )
                    .bind(t)
                    .bind(main_only)
                    .fetch_optional(&mut *conn)
                    .await?;
                    Ok(r)
                })
            })
            .await?;
        if let Some((id,)) = warehouse {
            return Ok(Some(id));
        }
    }
    Err(Fail::from(
        "Inventory Management is enabled and this import updates \
         INVENTORY_CONTROLLED stock, but no active warehouse exists. \
         Activate a warehouse before importing — the CSV stock for an \
         INVENTORY_CONTROLLED product is physical stock and has nowhere to go.",
    ))
}

#[allow(clippy::too_many_arguments)]
async fn process_group(
    ctx: &Ctx,
    group_key: &str,
    rows: &[Row],
    mode: &str,
    summary: &mut Summary,
    errors: &mut Vec<Value>,
    caches: &mut Caches,
    ic_warehouse: Option<&str>,
) -> SResult<()> {
    let has_parent = rows.iter().any(|r| !r.is_variation());
    let parent_row = rows.iter().find(|r| !r.is_variation()).unwrap_or(&rows[0]);
    let variation_rows: Vec<&Row> = rows.iter().filter(|r| r.is_variation()).collect();
    let parent_sku = parent_row.sku();
    let existing_id = caches.product.get(&parent_sku).cloned();

    if existing_id.is_some() && mode == "create" {
        summary.products_skipped += 1;
        return Ok(());
    }

    let mut existing_mode: Option<String> = None;
    let product_id = if let Some(existing) = &existing_id {
        if has_parent {
            existing_mode =
                Some(update_product(ctx, existing, parent_row, summary, errors, caches).await?);
        }
        existing.clone()
    } else {
        create_product(
            ctx,
            parent_row,
            summary,
            errors,
            caches,
            !variation_rows.is_empty(),
        )
        .await?
    };

    if existing_id.is_some() && existing_mode.is_none() {
        existing_mode = Some(product_mode(ctx, &product_id).await?);
    }
    let product_mode = existing_mode
        .clone()
        .unwrap_or_else(|| "MANAGED_STOCK".to_string());

    for v_row in &variation_rows {
        process_variation(
            ctx,
            &product_id,
            v_row,
            mode,
            summary,
            errors,
            caches,
            &product_mode,
            ic_warehouse,
        )
        .await?;
    }

    // IC simple re-import: CSV stock re-levels physical stock.
    if existing_id.is_some()
        && existing_mode.as_deref() == Some("INVENTORY_CONTROLLED")
        && let Some(warehouse) = ic_warehouse
    {
        let parent_type = parent_row.row_type();
        let is_variable = parent_type == "variable" || parent_type == "variable-subscription";
        if !is_variable && let Some(stock) = parse_int(parent_row.get("Stock")) {
            set_physical_stock_level(ctx, &product_id, None, warehouse, stock).await?;
        }
    }

    // Variable parent price fallback: lowest variant price fills a
    // still-zero stored parent price when CSV parent price is empty.
    if !variation_rows.is_empty() {
        let is_variable_parent = parent_row.row_type().contains("variable");
        let explicit = parse_price(parent_row.get("Regular price"))
            .or_else(|| parse_price(parent_row.get("Price")));
        if is_variable_parent && explicit.is_none() {
            let lowest = variation_rows
                .iter()
                .filter_map(|r| {
                    parse_price(r.get("Sale price")).or_else(|| {
                        parse_price(r.get("Regular price")).or_else(|| parse_price(r.get("Price")))
                    })
                })
                .fold(None::<f64>, |acc, p| Some(acc.map_or(p, |a: f64| a.min(p))));
            if let Some(lowest) = lowest {
                let t = ctx.tenant;
                let pid = product_id.clone();
                let current: Option<Option<rust_decimal::Decimal>> = ctx
                    .run(|conn| {
                        Box::pin(async move {
                            let r = sqlx::query_scalar(
                                r#"SELECT "basePrice" FROM "Product"
                                   WHERE tenant_id=$1::uuid AND id=$2"#,
                            )
                            .bind(t)
                            .bind(&pid)
                            .fetch_optional(&mut *conn)
                            .await?;
                            Ok(r)
                        })
                    })
                    .await?;
                let stored_zero = match current {
                    None => true,
                    Some(v) => v.map(|d| d == rust_decimal::Decimal::ZERO).unwrap_or(true),
                };
                if stored_zero {
                    let pid = product_id.clone();
                    ctx.run(|conn| {
                        Box::pin(async move {
                            sqlx::query(
                                r#"UPDATE "Product" SET "basePrice"=$3, "updatedAt"=now()
                                   WHERE tenant_id=$1::uuid AND id=$2"#,
                            )
                            .bind(t)
                            .bind(&pid)
                            .bind(dec(lowest))
                            .execute(&mut *conn)
                            .await?;
                            Ok(())
                        })
                    })
                    .await?;
                }
            }
        }
    }

    let _ = group_key;
    sync_effective_price(ctx, &product_id).await
}

async fn product_mode(ctx: &Ctx, product_id: &str) -> SResult<String> {
    let t = ctx.tenant;
    let pid = product_id.to_string();
    let mode: Option<Option<String>> = ctx
        .run(|conn| {
            Box::pin(async move {
                let r = sqlx::query_scalar(
                    r#"SELECT "availabilityMode"::text FROM "Product"
                       WHERE tenant_id=$1::uuid AND id=$2"#,
                )
                .bind(t)
                .bind(&pid)
                .fetch_optional(&mut *conn)
                .await?;
                Ok(r)
            })
        })
        .await?;
    Ok(mode
        .flatten()
        .unwrap_or_else(|| "MANAGED_STOCK".to_string()))
}

/// Node ProductsService.syncEffectivePrice.
async fn sync_effective_price(ctx: &Ctx, product_id: &str) -> SResult<()> {
    let t = ctx.tenant;
    let pid = product_id.to_string();
    ctx.run(|conn| {
        Box::pin(async move {
            #[allow(clippy::type_complexity)]
            let row: Option<(
                Option<String>,
                Option<rust_decimal::Decimal>,
                Option<rust_decimal::Decimal>,
                Option<rust_decimal::Decimal>,
            )> = sqlx::query_as(
                r#"SELECT type, "basePrice", "salePrice", "effectivePrice"
                   FROM "Product" WHERE tenant_id=$1::uuid AND id=$2"#,
            )
            .bind(t)
            .bind(&pid)
            .fetch_optional(&mut *conn)
            .await?;
            let Some((ty, base, sale, effective)) = row else {
                return Ok(());
            };
            let variants = if ty.as_deref() == Some("variable") {
                let rows: Vec<(Option<rust_decimal::Decimal>, Option<rust_decimal::Decimal>)> =
                    sqlx::query_as(
                        r#"SELECT price, "salePrice" FROM "ProductVariant"
                       WHERE tenant_id=$1::uuid AND "productId"=$2"#,
                    )
                    .bind(t)
                    .bind(&pid)
                    .fetch_all(&mut *conn)
                    .await?;
                rows.into_iter()
                    .map(
                        |(price, sale_price)| ecomate_domain::catalog::VariantPrice {
                            price,
                            sale_price,
                        },
                    )
                    .collect()
            } else {
                Vec::new()
            };
            let value =
                ecomate_domain::catalog::effective_price(ty.as_deref(), base, sale, &variants);
            if effective != Some(value) {
                sqlx::query(
                    r#"UPDATE "Product" SET "effectivePrice"=$3, "updatedAt"=now()
                       WHERE tenant_id=$1::uuid AND id=$2"#,
                )
                .bind(t)
                .bind(&pid)
                .bind(value)
                .execute(&mut *conn)
                .await?;
            }
            Ok(())
        })
    })
    .await
}

/// Node setPhysicalStockLevel via the stock engine.
async fn set_physical_stock_level(
    ctx: &Ctx,
    product_id: &str,
    variant_id: Option<&str>,
    warehouse_id: &str,
    quantity: i64,
) -> SResult<()> {
    let t = ctx.tenant;
    let (pid, vid, wid) = (
        product_id.to_string(),
        variant_id.map(str::to_string),
        warehouse_id.to_string(),
    );
    ctx.run(|conn| {
        Box::pin(async move {
            let existing: Option<(i64,)> = sqlx::query_as(
                r#"SELECT quantity FROM "PhysicalInventory"
                   WHERE tenant_id=$1::uuid AND "productId"=$2
                     AND "variantId" IS NOT DISTINCT FROM $3
                     AND "warehouseId"=$4 AND "binLocationId" IS NULL
                   LIMIT 1"#,
            )
            .bind(t)
            .bind(&pid)
            .bind(&vid)
            .bind(&wid)
            .fetch_optional(&mut *conn)
            .await?;
            let delta = quantity - existing.map(|(q,)| q).unwrap_or(0);
            if delta != 0 {
                crate::stock::repo_physical::operate_physical(
                    conn,
                    t,
                    "add",
                    &crate::stock::repo_physical::PhysicalOp {
                        product_id: &pid,
                        variant_id: vid.as_deref(),
                        warehouse_id: &wid,
                        qty: delta,
                        bin_location_id: None,
                        reference: "Stock level set by CSV re-import".to_string(),
                        performed_by: Some("csv-import"),
                        ledger_type: Some("ADJUSTMENT"),
                        unit_cost: None,
                        consumes_reservation: false,
                    },
                )
                .await
                .map_err(|e| {
                    Fail(
                        e.http
                            .message
                            .as_str()
                            .map(str::to_string)
                            .unwrap_or_else(|| e.http.message.to_string()),
                    )
                })?;
            }
            Ok(())
        })
    })
    .await
}

struct ParsedCategory {
    name: String,
    slug: String,
    path: String,
}

fn parse_categories(value: Option<&str>) -> Vec<ParsedCategory> {
    let Some(value) = value.filter(|v| !v.trim().is_empty()) else {
        return Vec::new();
    };
    value
        .split([',', '|'])
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|part| {
            let segments: Vec<&str> = part
                .split('>')
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .collect();
            let name = segments.last().copied().unwrap_or(part).to_string();
            ParsedCategory {
                slug: slugify(&name),
                name,
                path: part.to_string(),
            }
        })
        .collect()
}

fn parse_tags(value: Option<&str>) -> Vec<String> {
    let Some(value) = value.filter(|v| !v.trim().is_empty()) else {
        return Vec::new();
    };
    value
        .split(',')
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .collect()
}

fn parse_brand(value: Option<&str>) -> Option<String> {
    let value = value.filter(|v| !v.trim().is_empty())?;
    value
        .split(',')
        .map(str::trim)
        .find(|s| !s.is_empty())
        .map(str::to_string)
}

fn parse_images(value: Option<&str>) -> Vec<String> {
    let Some(value) = value.filter(|v| !v.trim().is_empty()) else {
        return Vec::new();
    };
    value
        .split(['|', ','])
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .collect()
}

/// Ordered seoMeta (insertion order matters for Node's
/// JSON.stringify unchanged comparison).
type SeoMeta = Vec<(String, Value)>;

fn build_seo_meta(data: &CsvRow) -> SeoMeta {
    let mut meta: SeoMeta = Vec::new();
    let mut push = |key: &str, value: Value| meta.push((key.to_string(), value));
    if let Some(backorders) = data
        .get("Backorders allowed?")
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        let v = match backorders {
            "0" => "no",
            "1" => "yes",
            "notify" => "notify",
            other => other,
        };
        push("backorders", json!(v));
    }
    for (header, key) in [
        ("Weight (kg)", "weight"),
        ("Length (cm)", "length"),
        ("Width (cm)", "width"),
        ("Height (cm)", "height"),
        ("Tax class", "taxClass"),
        ("Tax status", "taxStatus"),
        ("Visibility in catalog", "visibility"),
        ("Purchase note", "purchaseNote"),
        ("Date sale price starts", "salePriceStart"),
        ("Date sale price ends", "salePriceEnd"),
    ] {
        if let Some(v) = data.get(header).map(str::trim).filter(|s| !s.is_empty()) {
            push(key, json!(v));
        }
    }
    if data
        .get("Categories")
        .map(str::trim)
        .is_some_and(|s| !s.is_empty())
    {
        let parsed = parse_categories(data.get("Categories"));
        push(
            "allCategories",
            json!(
                parsed
                    .iter()
                    .map(|c| json!({"name": c.name, "slug": c.slug, "path": c.path}))
                    .collect::<Vec<_>>()
            ),
        );
    }
    meta
}

fn seo_with_stock_status(data: &CsvRow, parsed_stock: Option<i64>) -> SeoMeta {
    let mut meta = build_seo_meta(data);
    match parsed_stock {
        Some(s) if s <= 0 => meta.push(("stockStatus".into(), json!("outofstock"))),
        None => match data.get("In stock?").map(str::trim) {
            Some("1") => meta.push(("stockStatus".into(), json!("instock"))),
            Some("0") => meta.push(("stockStatus".into(), json!("outofstock"))),
            _ => {}
        },
        _ => {}
    }
    meta
}

fn seo_to_json(meta: &SeoMeta) -> Value {
    let mut obj = serde_json::Map::new();
    for (k, v) in meta {
        obj.insert(k.clone(), v.clone());
    }
    Value::Object(obj)
}

/// JS JSON.stringify of intended seoMeta (insertion order, minus
/// `attributes`) for the unchanged comparison.
fn seo_stringify_intended(meta: &SeoMeta) -> String {
    let parts: Vec<String> = meta
        .iter()
        .filter(|(k, _)| k != "attributes")
        .map(|(k, v)| {
            format!(
                "{}:{}",
                serde_json::to_string(k).unwrap_or_default(),
                js_stringify(v)
            )
        })
        .collect();
    format!("{{{}}}", parts.join(","))
}

/// JS JSON.stringify of the stored seoMeta: jsonb returns keys
/// sorted by (length, bytes) recursively; `attributes` stripped.
fn seo_stringify_stored(value: &Value) -> String {
    let obj = value.as_object();
    let mut keys: Vec<&String> = obj
        .map(|o| o.keys().filter(|k| *k != "attributes").collect())
        .unwrap_or_default();
    keys.sort_by(|a, b| a.len().cmp(&b.len()).then_with(|| a.cmp(b)));
    let parts: Vec<String> = keys
        .iter()
        .map(|k| {
            format!(
                "{}:{}",
                serde_json::to_string(k).unwrap_or_default(),
                js_stringify_jsonb(obj.map(|o| &o[*k]).unwrap_or(&Value::Null))
            )
        })
        .collect();
    format!("{{{}}}", parts.join(","))
}

fn js_stringify(v: &Value) -> String {
    match v {
        Value::Object(o) => {
            // Intended nested objects keep construction order; the
            // only nested shape is allCategories {name,slug,path},
            // which serde Map (BTree) would reorder — rebuild it.
            if o.contains_key("name") && o.contains_key("slug") && o.contains_key("path") {
                return format!(
                    "{{\"name\":{},\"slug\":{},\"path\":{}}}",
                    js_stringify(&o["name"]),
                    js_stringify(&o["slug"]),
                    js_stringify(&o["path"])
                );
            }
            let parts: Vec<String> = o
                .iter()
                .map(|(k, val)| {
                    format!(
                        "{}:{}",
                        serde_json::to_string(k).unwrap_or_default(),
                        js_stringify(val)
                    )
                })
                .collect();
            format!("{{{}}}", parts.join(","))
        }
        Value::Array(a) => format!(
            "[{}]",
            a.iter().map(js_stringify).collect::<Vec<_>>().join(",")
        ),
        other => serde_json::to_string(other).unwrap_or_default(),
    }
}

fn js_stringify_jsonb(v: &Value) -> String {
    match v {
        Value::Object(o) => {
            let mut keys: Vec<&String> = o.keys().collect();
            keys.sort_by(|a, b| a.len().cmp(&b.len()).then_with(|| a.cmp(b)));
            let parts: Vec<String> = keys
                .iter()
                .map(|k| {
                    format!(
                        "{}:{}",
                        serde_json::to_string(k).unwrap_or_default(),
                        js_stringify_jsonb(&o[*k])
                    )
                })
                .collect();
            format!("{{{}}}", parts.join(","))
        }
        Value::Array(a) => format!(
            "[{}]",
            a.iter()
                .map(js_stringify_jsonb)
                .collect::<Vec<_>>()
                .join(",")
        ),
        other => serde_json::to_string(other).unwrap_or_default(),
    }
}

async fn resolve_categories(
    ctx: &Ctx,
    categories: &[ParsedCategory],
    summary: &mut Summary,
    caches: &mut Caches,
) -> SResult<Vec<String>> {
    let t = ctx.tenant;
    let mut ids: Vec<String> = Vec::new();
    let mut seen: HashSet<String> = HashSet::new();
    for cat in categories {
        let segments: Vec<&str> = cat
            .path
            .split('>')
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .collect();
        let mut parent_id: Option<String> = None;
        let mut current_path = String::new();
        for seg in segments {
            current_path = if current_path.is_empty() {
                seg.to_string()
            } else {
                format!("{current_path} > {seg}")
            };
            let level_id = if let Some(cached) = caches.category_by_path.get(&current_path) {
                summary.categories_reused += 1;
                cached.clone()
            } else {
                let slug = slugify(seg);
                // Slug fallback (Node: parentId filter omitted when
                // parent is null, exact otherwise).
                let slug_match: Option<(String,)> = ctx
                    .run(|conn| {
                        let (slug, parent) = (slug.clone(), parent_id.clone());
                        Box::pin(async move {
                            let r = sqlx::query_as(
                                r#"SELECT id FROM "Category"
                                   WHERE tenant_id=$1::uuid AND slug=$2
                                     AND ($3::text IS NULL OR "parentId"=$3)
                                   LIMIT 1"#,
                            )
                            .bind(t)
                            .bind(&slug)
                            .bind(&parent)
                            .fetch_optional(&mut *conn)
                            .await?;
                            Ok(r)
                        })
                    })
                    .await?;
                if let Some((id,)) = slug_match {
                    summary.categories_reused += 1;
                    caches
                        .category_by_path
                        .insert(current_path.clone(), id.clone());
                    id
                } else {
                    let sort_order = caches.sort_order;
                    caches.sort_order += 1;
                    let (name, parent) = (seg.to_string(), parent_id.clone());
                    let created: String = ctx
                        .run(|conn| {
                            Box::pin(async move {
                                let r = sqlx::query_scalar(
                                    r#"INSERT INTO "Category"
                                         (id, tenant_id, name, slug, "parentId",
                                          "sortOrder", "isActive", "createdAt", "updatedAt")
                                       VALUES (gen_random_uuid()::text,$1::uuid,$2,$3,$4,$5,
                                         true,now(),now())
                                       RETURNING id"#,
                                )
                                .bind(t)
                                .bind(&name)
                                .bind(&slug)
                                .bind(&parent)
                                .bind(sort_order)
                                .fetch_one(&mut *conn)
                                .await?;
                                Ok(r)
                            })
                        })
                        .await?;
                    summary.categories_created += 1;
                    caches
                        .category_by_path
                        .insert(current_path.clone(), created.clone());
                    created
                }
            };
            parent_id = Some(level_id.clone());
            if seen.insert(level_id.clone()) {
                ids.push(level_id);
            }
        }
    }
    Ok(ids)
}

async fn resolve_tags(
    ctx: &Ctx,
    tag_names: &[String],
    summary: &mut Summary,
    caches: &mut Caches,
) -> SResult<Vec<String>> {
    let t = ctx.tenant;
    let mut ids = Vec::new();
    for name in tag_names {
        let slug = slugify(name);
        if let Some(cached) = caches.tag.get(&slug) {
            summary.tags_reused += 1;
            ids.push(cached.clone());
        } else {
            let nm = name.clone();
            let created: String = ctx
                .run(|conn| {
                    let slug = slug.clone();
                    Box::pin(async move {
                        let r = sqlx::query_scalar(
                            r#"INSERT INTO "Tag"
                                 (id, tenant_id, name, slug, "productCount",
                                  "createdAt", "updatedAt")
                               VALUES (gen_random_uuid()::text,$1::uuid,$2,$3,1,now(),now())
                               RETURNING id"#,
                        )
                        .bind(t)
                        .bind(&nm)
                        .bind(&slug)
                        .fetch_one(&mut *conn)
                        .await?;
                        Ok(r)
                    })
                })
                .await?;
            summary.tags_created += 1;
            caches.tag.insert(slug, created.clone());
            ids.push(created);
        }
    }
    Ok(ids)
}

async fn resolve_brand(ctx: &Ctx, brand_name: &str, caches: &mut Caches) -> SResult<String> {
    let slug = slugify(brand_name.trim());
    if let Some(cached) = caches.brand.get(&slug) {
        return Ok(cached.clone());
    }
    let t = ctx.tenant;
    let name = brand_name.trim().to_string();
    let id: String = ctx
        .run(|conn| {
            let slug = slug.clone();
            Box::pin(async move {
                // Node upsert by slug, update {} (keep as-is).
                let inserted: Option<(String,)> = sqlx::query_as(
                    r#"INSERT INTO "Brand"
                         (id, tenant_id, name, slug, "isActive", "createdAt", "updatedAt")
                       VALUES (gen_random_uuid()::text,$1::uuid,$2,$3,true,now(),now())
                       ON CONFLICT DO NOTHING RETURNING id"#,
                )
                .bind(t)
                .bind(&name)
                .bind(&slug)
                .fetch_optional(&mut *conn)
                .await?;
                if let Some((id,)) = inserted {
                    return Ok(id);
                }
                let existing: (String,) = sqlx::query_as(
                    r#"SELECT id FROM "Brand" WHERE tenant_id=$1::uuid AND slug=$2 LIMIT 1"#,
                )
                .bind(t)
                .bind(&slug)
                .fetch_one(&mut *conn)
                .await?;
                Ok(existing.0)
            })
        })
        .await?;
    caches.brand.insert(slug, id.clone());
    Ok(id)
}

fn normalize_attr_name(name: &str) -> String {
    let clean = name.strip_prefix("pa_").unwrap_or(name);
    // replace(/[-_]+/g, ' ')
    let mut spaced = String::with_capacity(clean.len());
    let mut in_sep = false;
    for c in clean.chars() {
        if c == '-' || c == '_' {
            if !in_sep {
                spaced.push(' ');
                in_sep = true;
            }
        } else {
            spaced.push(c);
            in_sep = false;
        }
    }
    // replace(/\b\w/g, upper) then trim
    let mut out = String::with_capacity(spaced.len());
    let mut prev_word = false;
    for c in spaced.chars() {
        let is_word = c.is_ascii_alphanumeric() || c == '_';
        if is_word && !prev_word {
            out.extend(c.to_uppercase());
        } else {
            out.push(c);
        }
        prev_word = is_word;
    }
    out.trim().to_string()
}

async fn resolve_attributes(
    ctx: &Ctx,
    attrs: &[Attr],
    summary: &mut Summary,
    caches: &mut Caches,
) -> SResult<Vec<ResolvedAttr>> {
    let t = ctx.tenant;
    let mut result = Vec::new();
    for attr in attrs {
        let normalized = normalize_attr_name(&attr.name);
        let key = normalized.to_lowercase();
        if !caches.attribute.contains_key(&key) {
            let name = normalized.clone();
            let id: String = ctx
                .run(|conn| {
                    Box::pin(async move {
                        let r = sqlx::query_scalar(
                            r#"INSERT INTO "Attribute"
                                 (id, tenant_id, name, "createdAt", "updatedAt")
                               VALUES (gen_random_uuid()::text,$1::uuid,$2,now(),now())
                               RETURNING id"#,
                        )
                        .bind(t)
                        .bind(&name)
                        .fetch_one(&mut *conn)
                        .await?;
                        Ok(r)
                    })
                })
                .await?;
            summary.attributes_imported += 1;
            caches.attribute.insert(
                key.clone(),
                CachedAttribute {
                    id,
                    values: HashMap::new(),
                },
            );
        }
        let mut resolved_values: Vec<(String, String)> = Vec::new();
        for raw in &attr.values {
            let v = raw.trim();
            if v.is_empty() {
                continue;
            }
            let value_key = v.to_lowercase();
            let (attr_id, sort_order, existing) = {
                let cached = caches
                    .attribute
                    .get(&key)
                    .ok_or_else(|| Fail::from("attribute cache missing"))?;
                (
                    cached.id.clone(),
                    cached.values.len() as i64,
                    cached.values.get(&value_key).cloned(),
                )
            };
            let value_id = match existing {
                Some(id) => id,
                None => {
                    let value = v.to_string();
                    let id: String = ctx
                        .run(|conn| {
                            Box::pin(async move {
                                let r = sqlx::query_scalar(
                                    r#"INSERT INTO "AttributeValue"
                                         (id, tenant_id, value, "sortOrder",
                                          "attributeId", "createdAt", "updatedAt")
                                       VALUES (gen_random_uuid()::text,$1::uuid,$2,$3,$4,
                                         now(),now())
                                       RETURNING id"#,
                                )
                                .bind(t)
                                .bind(&value)
                                .bind(sort_order)
                                .bind(&attr_id)
                                .fetch_one(&mut *conn)
                                .await?;
                                Ok(r)
                            })
                        })
                        .await?;
                    if let Some(cached) = caches.attribute.get_mut(&key) {
                        cached.values.insert(value_key, id.clone());
                    }
                    id
                }
            };
            resolved_values.push((value_id, v.to_string()));
        }
        if !resolved_values.is_empty() {
            result.push(ResolvedAttr {
                name: normalized,
                values: resolved_values,
            });
        }
    }
    Ok(result)
}

fn unique_slug(base: &str, slugs: &mut HashSet<String>) -> String {
    let mut slug = base.to_string();
    let mut counter = 1;
    while slugs.contains(&slug) {
        slug = format!("{base}-{counter}");
        counter += 1;
    }
    slugs.insert(slug.clone());
    slug
}

async fn ingest_image(
    ctx: &Ctx,
    url: &str,
    summary: &mut Summary,
    errors: &mut Vec<Value>,
    caches: &mut Caches,
    row_number: i64,
) -> Option<String> {
    let trimmed = url.trim();
    if trimmed.is_empty() {
        return None;
    }
    if let Some(existing) = caches.media.get(trimmed) {
        summary.images_reused += 1;
        return Some(existing.clone());
    }
    match media::ingest_from_url(ctx, trimmed).await {
        Ok(ingested) => {
            summary.images_imported += 1;
            caches
                .media
                .insert(trimmed.to_string(), ingested.url.clone());
            Some(ingested.url)
        }
        Err(e) => {
            summary.images_failed += 1;
            errors.push(err_entry(
                row_number,
                url,
                "IMAGE_DOWNLOAD_FAILED",
                &format!("Image failed: {}: {url}", e.0),
            ));
            None
        }
    }
}

async fn process_product_images(
    ctx: &Ctx,
    product_id: &str,
    urls: &[String],
    summary: &mut Summary,
    errors: &mut Vec<Value>,
    caches: &mut Caches,
    row_number: i64,
) -> SResult<()> {
    let mut resolved: Vec<String> = Vec::new();
    for url in urls {
        if let Some(ingested) = ingest_image(ctx, url, summary, errors, caches, row_number).await {
            resolved.push(ingested);
        }
    }
    if !resolved.is_empty() {
        let synced = media::sync_entity_images(ctx, "product", product_id, &resolved).await?;
        let t = ctx.tenant;
        let pid = product_id.to_string();
        ctx.run(|conn| {
            Box::pin(async move {
                sqlx::query(
                    r#"UPDATE "Product" SET images=$3, "updatedAt"=now()
                       WHERE tenant_id=$1::uuid AND id=$2"#,
                )
                .bind(t)
                .bind(&pid)
                .bind(json!(synced))
                .execute(&mut *conn)
                .await?;
                Ok(())
            })
        })
        .await?;
    }
    Ok(())
}

#[allow(clippy::too_many_arguments)]
async fn create_product(
    ctx: &Ctx,
    row: &Row,
    summary: &mut Summary,
    errors: &mut Vec<Value>,
    caches: &mut Caches,
    skip_variant_generation: bool,
) -> SResult<String> {
    let data = &row.data;
    let sku = row.sku();
    let ty = row.row_type();
    let is_variable = ty == "variable" || ty == "variable-subscription";

    let categories = parse_categories(data.get("Categories"));
    let tags = parse_tags(data.get("Tags"));
    let tag_ids = if tags.is_empty() {
        Vec::new()
    } else {
        resolve_tags(ctx, &tags, summary, caches).await?
    };
    let images = parse_images(data.get("Images"));
    let brand_id = match parse_brand(data.get("Brands")) {
        Some(name) => Some(resolve_brand(ctx, &name, caches).await?),
        None => None,
    };
    let category_ids = resolve_categories(ctx, &categories, summary, caches).await?;
    let category_id = category_ids.first().cloned();

    let name = data
        .get("Name")
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(&sku)
        .to_string();
    let slug = match data.get("Slug").map(str::trim).filter(|s| !s.is_empty()) {
        Some(s) => s.to_string(),
        None => unique_slug(&slugify(&name), &mut caches.slugs),
    };
    let parsed_price =
        parse_price(data.get("Regular price")).or_else(|| parse_price(data.get("Price")));
    let base_price = parsed_price.unwrap_or(0.0);
    let sale_price = parse_price(data.get("Sale price"));
    let parsed_stock = parse_int(data.get("Stock"));
    let stock = if !is_variable && parsed_stock.is_some_and(|s| s > 0) {
        parsed_stock.unwrap_or(0)
    } else {
        0
    };
    let mut seo = seo_with_stock_status(data, parsed_stock);
    let is_featured = data.get("Is featured?") == Some("1");
    let is_active = data.get("Published") != Some("0") && data.get("Published") != Some("-1");

    let attrs = extract_attributes(data);
    let resolved_attrs = if attrs.is_empty() {
        Vec::new()
    } else {
        resolve_attributes(ctx, &attrs, summary, caches).await?
    };
    if !is_variable && !resolved_attrs.is_empty() {
        seo.push((
            "attributes".into(),
            json!(
                resolved_attrs
                    .iter()
                    .map(|a| json!({
                        "name": a.name,
                        "values": a.values.iter().map(|v| v.1.clone()).collect::<Vec<_>>(),
                    }))
                    .collect::<Vec<_>>()
            ),
        ));
    }

    let t = ctx.tenant;
    let description = data
        .get("Description")
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string);
    let short_desc = data
        .get("Short description")
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string);
    let (nm, sl, sk) = (name, slug.clone(), sku.clone());
    let product_type = if is_variable { "variable" } else { "simple" };
    let seo_json = seo_to_json(&seo);
    let tags_json = json!(tags);
    let (cat_ids, tg_ids) = (category_ids, tag_ids);
    let product_id: String = ctx
        .run(|conn| {
            Box::pin(async move {
                let id: String = sqlx::query_scalar(
                    r#"INSERT INTO "Product"
                         (id, tenant_id, name, slug, sku, type, description,
                          "shortDesc", "basePrice", "salePrice", stock,
                          "categoryId", "brandId", tags, images, "seoMeta",
                          "isFeatured", "isActive", "manageStock",
                          "createdAt", "updatedAt")
                       VALUES (gen_random_uuid()::text,$1::uuid,$2,$3,$4,$5,$6,$7,
                         $8,$9,$10,$11,$12,$13,'[]'::jsonb,$14,$15,$16,true,
                         now(),now())
                       RETURNING id"#,
                )
                .bind(t)
                .bind(&nm)
                .bind(&sl)
                .bind(&sk)
                .bind(product_type)
                .bind(&description)
                .bind(&short_desc)
                .bind(dec(base_price))
                .bind(sale_price.map(dec))
                .bind(stock)
                .bind(&category_id)
                .bind(&brand_id)
                .bind(&tags_json)
                .bind(&seo_json)
                .bind(is_featured)
                .bind(is_active)
                .fetch_one(&mut *conn)
                .await?;
                for cid in &cat_ids {
                    sqlx::query(
                        r#"INSERT INTO "ProductCategory"
                             (id, tenant_id, "productId", "categoryId")
                           VALUES (gen_random_uuid()::text,$1::uuid,$2,$3)
                           ON CONFLICT DO NOTHING"#,
                    )
                    .bind(t)
                    .bind(&id)
                    .bind(cid)
                    .execute(&mut *conn)
                    .await?;
                }
                for tid in &tg_ids {
                    sqlx::query(
                        r#"INSERT INTO "ProductTag"
                             (id, tenant_id, "productId", "tagId")
                           VALUES (gen_random_uuid()::text,$1::uuid,$2,$3)
                           ON CONFLICT DO NOTHING"#,
                    )
                    .bind(t)
                    .bind(&id)
                    .bind(tid)
                    .execute(&mut *conn)
                    .await?;
                }
                Ok(id)
            })
        })
        .await?;
    caches.product.insert(sku.clone(), product_id.clone());
    caches.slugs.insert(slug);

    if !images.is_empty() {
        process_product_images(
            ctx,
            &product_id,
            &images,
            summary,
            errors,
            caches,
            row.row_number,
        )
        .await?;
    }
    summary.products_created += 1;

    if is_variable && !resolved_attrs.is_empty() && !skip_variant_generation {
        generate_variant_combinations(ctx, &product_id, &resolved_attrs, &sku, base_price).await?;
    }
    Ok(product_id)
}

async fn generate_variant_combinations(
    ctx: &Ctx,
    product_id: &str,
    resolved_attrs: &[ResolvedAttr],
    product_sku: &str,
    base_price: f64,
) -> SResult<()> {
    // Cartesian product, Node order.
    let mut combos: Vec<Vec<(String, String)>> = vec![Vec::new()];
    for attr in resolved_attrs {
        let mut next = Vec::new();
        for combo in &combos {
            for value in &attr.values {
                let mut c = combo.clone();
                c.push(value.clone());
                next.push(c);
            }
        }
        combos = next;
    }
    let t = ctx.tenant;
    for combo in &combos {
        let suffix = combo
            .iter()
            .map(|v| v.1.as_str())
            .collect::<Vec<_>>()
            .join(" / ");
        let var_sku = format!(
            "{product_sku}-{}",
            suffix
                .split_whitespace()
                .collect::<Vec<_>>()
                .join("-")
                .replace('/', "_")
                .to_uppercase()
        );
        let pid = product_id.to_string();
        let value_ids: Vec<String> = combo.iter().map(|v| v.0.clone()).collect();
        ctx.run(|conn| {
            Box::pin(async move {
                let vid: String = sqlx::query_scalar(
                    r#"INSERT INTO "ProductVariant"
                         (id, tenant_id, "productId", sku, price, stock,
                          "createdAt", "updatedAt")
                       VALUES (gen_random_uuid()::text,$1::uuid,$2,$3,$4,0,now(),now())
                       RETURNING id"#,
                )
                .bind(t)
                .bind(&pid)
                .bind(&var_sku)
                .bind(dec(base_price))
                .fetch_one(&mut *conn)
                .await?;
                for av in &value_ids {
                    sqlx::query(
                        r#"INSERT INTO "ProductVariantAttributeValue"
                             (id, tenant_id, "variantId", "attributeValueId")
                           VALUES (gen_random_uuid()::text,$1::uuid,$2,$3)
                           ON CONFLICT DO NOTHING"#,
                    )
                    .bind(t)
                    .bind(&vid)
                    .bind(av)
                    .execute(&mut *conn)
                    .await?;
                }
                Ok(())
            })
        })
        .await?;
    }
    if !combos.is_empty() {
        let pid = product_id.to_string();
        ctx.run(|conn| {
            Box::pin(async move {
                sqlx::query(
                    r#"UPDATE "Product" SET type='variable', "updatedAt"=now()
                       WHERE tenant_id=$1::uuid AND id=$2"#,
                )
                .bind(t)
                .bind(&pid)
                .execute(&mut *conn)
                .await?;
                Ok(())
            })
        })
        .await?;
    }
    Ok(())
}

struct IntendedUpdate {
    name: Option<String>,
    description: Option<Option<String>>,
    short_desc: Option<Option<String>>,
    base_price: Option<f64>,
    sale_price: Option<f64>,
    managed_stock: Option<i64>,
    category_id: Option<String>,
    category_ids: Vec<String>,
    brand_id: Option<String>,
    tags: Vec<String>,
    tag_ids: Vec<String>,
    product_type: String,
    slug: Option<String>,
    seo: SeoMeta,
    is_featured: bool,
    is_active: bool,
    manage_stock: Option<bool>,
}

async fn update_product(
    ctx: &Ctx,
    product_id: &str,
    row: &Row,
    summary: &mut Summary,
    errors: &mut Vec<Value>,
    caches: &mut Caches,
) -> SResult<String> {
    let data = &row.data;
    let categories = parse_categories(data.get("Categories"));
    let tags = parse_tags(data.get("Tags"));
    let tag_ids = if tags.is_empty() {
        Vec::new()
    } else {
        resolve_tags(ctx, &tags, summary, caches).await?
    };
    let images = parse_images(data.get("Images"));
    let brand_id = match parse_brand(data.get("Brands")) {
        Some(name) => Some(resolve_brand(ctx, &name, caches).await?),
        None => None,
    };
    let category_ids = resolve_categories(ctx, &categories, summary, caches).await?;
    let category_id = category_ids.first().cloned();

    let ty = row.row_type();
    let is_variable = ty == "variable" || ty == "variable-subscription";
    let existing_mode = product_mode(ctx, product_id).await?;
    let parsed_price =
        parse_price(data.get("Regular price")).or_else(|| parse_price(data.get("Price")));
    let parsed_stock = parse_int(data.get("Stock"));
    let stock = if !is_variable && parsed_stock.is_some_and(|s| s > 0) {
        parsed_stock.unwrap_or(0)
    } else {
        0
    };
    let seo = seo_with_stock_status(data, parsed_stock);
    let slug = data
        .get("Slug")
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string);
    if let Some(s) = &slug {
        caches.slugs.insert(s.clone());
    }
    let ic = existing_mode == "INVENTORY_CONTROLLED";
    let intended = IntendedUpdate {
        name: data
            .get("Name")
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string),
        description: data.get("Description").map(|v| {
            let v = v.trim();
            if v.is_empty() {
                None
            } else {
                Some(v.to_string())
            }
        }),
        short_desc: data.get("Short description").map(|v| {
            let v = v.trim();
            if v.is_empty() {
                None
            } else {
                Some(v.to_string())
            }
        }),
        base_price: if parsed_price.is_some() || !is_variable {
            Some(parsed_price.unwrap_or(0.0))
        } else {
            None
        },
        sale_price: parse_price(data.get("Sale price")),
        managed_stock: if ic { None } else { Some(stock) },
        category_id,
        category_ids,
        brand_id,
        tags,
        tag_ids,
        product_type: if is_variable {
            "variable".to_string()
        } else {
            ty
        },
        slug,
        seo,
        is_featured: data.get("Is featured?") == Some("1"),
        is_active: data.get("Published") != Some("0") && data.get("Published") != Some("-1"),
        manage_stock: if ic {
            None
        } else {
            Some(existing_mode == "MANAGED_STOCK")
        },
    };

    if is_product_unchanged(ctx, product_id, &intended).await? {
        summary.products_skipped += 1;
        return Ok(existing_mode);
    }

    let t = ctx.tenant;
    let pid = product_id.to_string();
    let seo_json = seo_to_json(&intended.seo);
    let tags_json = json!(intended.tags);
    ctx.run(|conn| {
        Box::pin(async move {
            // Dynamic SET over intended keys present (Node updateData).
            let mut sets: Vec<String> = Vec::new();
            let mut n = 2;
            let mut next = || {
                n += 1;
                n
            };
            // Placeholders are assigned in bind order below; build
            // the SQL with the same sequence.
            let mut cols: Vec<(&str, &str)> = Vec::new();
            if intended.name.is_some() {
                cols.push(("name", "::text"));
            }
            if intended.description.is_some() {
                cols.push(("description", "::text"));
            }
            if intended.short_desc.is_some() {
                cols.push(("\"shortDesc\"", "::text"));
            }
            if intended.base_price.is_some() {
                cols.push(("\"basePrice\"", "::numeric"));
            }
            cols.push(("\"salePrice\"", "::numeric"));
            if intended.managed_stock.is_some() {
                cols.push(("stock", "::bigint"));
            }
            cols.push(("\"categoryId\"", "::text"));
            cols.push(("\"brandId\"", "::text"));
            cols.push(("tags", "::jsonb"));
            cols.push(("type", "::text"));
            if intended.slug.is_some() {
                cols.push(("slug", "::text"));
            }
            cols.push(("\"seoMeta\"", "::jsonb"));
            cols.push(("\"isFeatured\"", "::boolean"));
            cols.push(("\"isActive\"", "::boolean"));
            if intended.manage_stock.is_some() {
                cols.push(("\"manageStock\"", "::boolean"));
            }
            for (col, cast) in &cols {
                sets.push(format!("{col}=${}{cast}", next()));
            }
            let sql = format!(
                "UPDATE \"Product\" SET {}, \"updatedAt\"=now() \
                 WHERE tenant_id=$1::uuid AND id=$2",
                sets.join(", ")
            );
            let mut q = sqlx::query(sqlx::AssertSqlSafe(sql.as_str()))
                .bind(t)
                .bind(&pid);
            if let Some(v) = &intended.name {
                q = q.bind(v.clone());
            }
            if let Some(v) = &intended.description {
                q = q.bind(v.clone());
            }
            if let Some(v) = &intended.short_desc {
                q = q.bind(v.clone());
            }
            if let Some(v) = intended.base_price {
                q = q.bind(dec(v));
            }
            q = q.bind(intended.sale_price.map(dec));
            if let Some(v) = intended.managed_stock {
                q = q.bind(v);
            }
            q = q.bind(intended.category_id.clone());
            q = q.bind(intended.brand_id.clone());
            q = q.bind(tags_json);
            q = q.bind(intended.product_type.clone());
            if let Some(v) = &intended.slug {
                q = q.bind(v.clone());
            }
            q = q.bind(seo_json);
            q = q.bind(intended.is_featured);
            q = q.bind(intended.is_active);
            if let Some(v) = intended.manage_stock {
                q = q.bind(v);
            }
            q.execute(&mut *conn).await?;

            sqlx::query(
                r#"DELETE FROM "ProductCategory"
                   WHERE tenant_id=$1::uuid AND "productId"=$2"#,
            )
            .bind(t)
            .bind(&pid)
            .execute(&mut *conn)
            .await?;
            for cid in &intended.category_ids {
                sqlx::query(
                    r#"INSERT INTO "ProductCategory"
                         (id, tenant_id, "productId", "categoryId")
                       VALUES (gen_random_uuid()::text,$1::uuid,$2,$3)
                       ON CONFLICT DO NOTHING"#,
                )
                .bind(t)
                .bind(&pid)
                .bind(cid)
                .execute(&mut *conn)
                .await?;
            }
            sqlx::query(
                r#"DELETE FROM "ProductTag"
                   WHERE tenant_id=$1::uuid AND "productId"=$2"#,
            )
            .bind(t)
            .bind(&pid)
            .execute(&mut *conn)
            .await?;
            for tid in &intended.tag_ids {
                sqlx::query(
                    r#"INSERT INTO "ProductTag"
                         (id, tenant_id, "productId", "tagId")
                       VALUES (gen_random_uuid()::text,$1::uuid,$2,$3)
                       ON CONFLICT DO NOTHING"#,
                )
                .bind(t)
                .bind(&pid)
                .bind(tid)
                .execute(&mut *conn)
                .await?;
            }
            Ok(())
        })
    })
    .await?;

    if !images.is_empty() {
        process_product_images(
            ctx,
            product_id,
            &images,
            summary,
            errors,
            caches,
            row.row_number,
        )
        .await?;
    }
    summary.products_updated += 1;
    Ok(existing_mode)
}

fn dec_to_f64(d: Option<rust_decimal::Decimal>) -> Option<f64> {
    d.and_then(|v| v.to_string().parse::<f64>().ok())
}

async fn is_product_unchanged(
    ctx: &Ctx,
    product_id: &str,
    intended: &IntendedUpdate,
) -> SResult<bool> {
    let t = ctx.tenant;
    let pid = product_id.to_string();
    #[allow(clippy::type_complexity)]
    let current: Option<(
        Option<String>,
        Option<String>,
        Option<String>,
        Option<String>,
        Option<rust_decimal::Decimal>,
        Option<rust_decimal::Decimal>,
        Option<i64>,
        Option<String>,
        Option<bool>,
        Option<bool>,
        Option<bool>,
        Option<String>,
        Option<String>,
        Option<Value>,
        Option<Value>,
    )> = ctx
        .run(|conn| {
            Box::pin(async move {
                let r = sqlx::query_as(
                    r#"SELECT name, slug, description, "shortDesc", "basePrice",
                              "salePrice", stock, type, "isFeatured", "isActive",
                              "manageStock", "categoryId", "brandId", tags, "seoMeta"
                       FROM "Product" WHERE tenant_id=$1::uuid AND id=$2"#,
                )
                .bind(t)
                .bind(&pid)
                .fetch_optional(&mut *conn)
                .await?;
                Ok(r)
            })
        })
        .await?;
    let Some((
        name,
        slug,
        description,
        short_desc,
        base_price,
        sale_price,
        stock,
        product_type,
        is_featured,
        is_active,
        manage_stock,
        category_id,
        brand_id,
        tags,
        seo_meta,
    )) = current
    else {
        return Ok(false);
    };
    // Node eq(): null==undefined; absent intended name never equals.
    if name != intended.name {
        return Ok(false);
    }
    let desc_intended: Option<String> = intended.description.clone().flatten();
    if description != desc_intended {
        return Ok(false);
    }
    let short_intended: Option<String> = intended.short_desc.clone().flatten();
    if short_desc != short_intended {
        return Ok(false);
    }
    if let Some(bp) = intended.base_price
        && dec_to_f64(base_price).unwrap_or(0.0) != bp
    {
        return Ok(false);
    }
    if dec_to_f64(sale_price) != intended.sale_price {
        return Ok(false);
    }
    if product_type.as_deref() != Some(intended.product_type.as_str()) {
        return Ok(false);
    }
    if is_featured != Some(intended.is_featured) || is_active != Some(intended.is_active) {
        return Ok(false);
    }
    if let Some(ms) = intended.manage_stock
        && manage_stock != Some(ms)
    {
        return Ok(false);
    }
    if let Some(ms) = intended.managed_stock
        && stock != Some(ms)
    {
        return Ok(false);
    }
    if category_id != intended.category_id || brand_id != intended.brand_id {
        return Ok(false);
    }
    let current_tags = tags.unwrap_or_else(|| json!([]));
    if js_stringify(&current_tags) != js_stringify(&json!(intended.tags)) {
        return Ok(false);
    }
    let current_seo = seo_meta.unwrap_or_else(|| json!({}));
    if seo_stringify_stored(&current_seo) != seo_stringify_intended(&intended.seo) {
        return Ok(false);
    }
    if let Some(s) = &intended.slug
        && slug.as_deref() != Some(s.as_str())
    {
        return Ok(false);
    }
    let pid2 = product_id.to_string();
    let (mut current_cats, mut current_tags_ids): (Vec<String>, Vec<String>) = ctx
        .run(|conn| {
            Box::pin(async move {
                let cats: Vec<(String,)> = sqlx::query_as(
                    r#"SELECT "categoryId" FROM "ProductCategory"
                       WHERE tenant_id=$1::uuid AND "productId"=$2"#,
                )
                .bind(t)
                .bind(&pid2)
                .fetch_all(&mut *conn)
                .await?;
                let tags: Vec<(String,)> = sqlx::query_as(
                    r#"SELECT "tagId" FROM "ProductTag"
                       WHERE tenant_id=$1::uuid AND "productId"=$2"#,
                )
                .bind(t)
                .bind(&pid2)
                .fetch_all(&mut *conn)
                .await?;
                Ok((
                    cats.into_iter().map(|(c,)| c).collect(),
                    tags.into_iter().map(|(c,)| c).collect(),
                ))
            })
        })
        .await?;
    let mut intended_cats = intended.category_ids.clone();
    let mut intended_tags = intended.tag_ids.clone();
    current_cats.sort();
    intended_cats.sort();
    current_tags_ids.sort();
    intended_tags.sort();
    Ok(current_cats == intended_cats && current_tags_ids == intended_tags)
}

#[allow(clippy::too_many_arguments)]
async fn process_variation(
    ctx: &Ctx,
    product_id: &str,
    row: &Row,
    mode: &str,
    summary: &mut Summary,
    errors: &mut Vec<Value>,
    caches: &mut Caches,
    product_mode: &str,
    ic_warehouse: Option<&str>,
) -> SResult<()> {
    let data = &row.data;
    let var_sku = row.sku();
    if var_sku.is_empty() {
        return Ok(());
    }
    let t = ctx.tenant;
    // Standalone product with the variation SKU: delete it unless it
    // has orders (Node structure repair).
    let standalone: Option<(String, bool)> = ctx
        .run(|conn| {
            let sku = var_sku.clone();
            Box::pin(async move {
                let r = sqlx::query_as(
                    r#"SELECT p.id, EXISTS(
                         SELECT 1 FROM "OrderItem" oi
                         WHERE oi.tenant_id=p.tenant_id AND oi."productId"=p.id)
                       FROM "Product" p
                       WHERE p.tenant_id=$1::uuid AND p.sku=$2 LIMIT 1"#,
                )
                .bind(t)
                .bind(&sku)
                .fetch_optional(&mut *conn)
                .await?;
                Ok(r)
            })
        })
        .await?;
    if let Some((standalone_id, has_orders)) = standalone {
        if has_orders {
            tracing::warn!(
                "Cannot delete standalone product for variation SKU {var_sku}: has orders"
            );
        } else {
            let sid = standalone_id;
            ctx.run(|conn| {
                Box::pin(async move {
                    sqlx::query(r#"DELETE FROM "Product" WHERE tenant_id=$1::uuid AND id=$2"#)
                        .bind(t)
                        .bind(&sid)
                        .execute(&mut *conn)
                        .await?;
                    Ok(())
                })
            })
            .await?;
            caches.product.remove(&var_sku);
        }
    }

    let existing_id = caches.variant.get(&var_sku).cloned();
    if existing_id.is_some() && mode == "create" {
        summary.products_skipped += 1;
        return Ok(());
    }

    let reg_price =
        parse_price(data.get("Regular price")).or_else(|| parse_price(data.get("Price")));
    let sale_price = parse_price(data.get("Sale price"));
    let stock = parse_int(data.get("Stock")).unwrap_or(0);
    let images = parse_images(data.get("Images"));
    let main_image = images.first().cloned();
    let var_attrs = extract_variation_attributes(data);
    let resolved = if var_attrs.is_empty() {
        Vec::new()
    } else {
        resolve_attributes(ctx, &var_attrs, summary, caches).await?
    };
    let is_ic = product_mode == "INVENTORY_CONTROLLED";

    if let Some(existing) = existing_id {
        let unchanged = is_variant_unchanged(
            ctx,
            &existing,
            product_id,
            reg_price,
            sale_price,
            if is_ic { None } else { Some(stock) },
            main_image.as_deref(),
        )
        .await?;
        if unchanged {
            if is_ic
                && let Some(warehouse) = ic_warehouse
                && let Some(csv_stock) = parse_int(data.get("Stock"))
            {
                set_physical_stock_level(ctx, product_id, Some(&existing), warehouse, csv_stock)
                    .await?;
            }
            summary.products_skipped += 1;
            return Ok(());
        }
        let (vid, pid) = (existing.clone(), product_id.to_string());
        let image = main_image.clone();
        ctx.run(|conn| {
            Box::pin(async move {
                let mut sets: Vec<String> = Vec::new();
                let mut n = 2;
                let mut cols: Vec<(&str, &str)> = Vec::new();
                if reg_price.is_some() {
                    cols.push(("price", "::numeric"));
                }
                if sale_price.is_some() {
                    cols.push(("\"salePrice\"", "::numeric"));
                }
                if !is_ic {
                    cols.push(("stock", "::bigint"));
                }
                if image.is_some() {
                    cols.push(("image", "::text"));
                }
                cols.push(("\"productId\"", "::text"));
                for (col, cast) in &cols {
                    n += 1;
                    sets.push(format!("{col}=${n}{cast}"));
                }
                let sql = format!(
                    "UPDATE \"ProductVariant\" SET {}, \"updatedAt\"=now() \
                     WHERE tenant_id=$1::uuid AND id=$2",
                    sets.join(", ")
                );
                let mut q = sqlx::query(sqlx::AssertSqlSafe(sql.as_str()))
                    .bind(t)
                    .bind(&vid);
                if let Some(v) = reg_price {
                    q = q.bind(dec(v));
                }
                if let Some(v) = sale_price {
                    q = q.bind(dec(v));
                }
                if !is_ic {
                    q = q.bind(stock);
                }
                if let Some(v) = &image {
                    q = q.bind(v.clone());
                }
                q = q.bind(pid);
                q.execute(&mut *conn).await?;
                Ok(())
            })
        })
        .await?;

        if let Some(image) = &main_image
            && let Some(ingested) =
                ingest_image(ctx, image, summary, errors, caches, row.row_number).await
        {
            media::sync_entity_images(ctx, "variant", &existing, &[ingested]).await?;
        }
        if !resolved.is_empty() {
            let vid = existing.clone();
            let value_ids: Vec<String> = resolved
                .iter()
                .flat_map(|a| a.values.iter().map(|v| v.0.clone()))
                .collect();
            ctx.run(|conn| {
                Box::pin(async move {
                    sqlx::query(
                        r#"DELETE FROM "ProductVariantAttributeValue"
                           WHERE tenant_id=$1::uuid AND "variantId"=$2"#,
                    )
                    .bind(t)
                    .bind(&vid)
                    .execute(&mut *conn)
                    .await?;
                    for av in &value_ids {
                        sqlx::query(
                            r#"INSERT INTO "ProductVariantAttributeValue"
                                 (id, tenant_id, "variantId", "attributeValueId")
                               VALUES (gen_random_uuid()::text,$1::uuid,$2,$3)
                               ON CONFLICT DO NOTHING"#,
                        )
                        .bind(t)
                        .bind(&vid)
                        .bind(av)
                        .execute(&mut *conn)
                        .await?;
                    }
                    Ok(())
                })
            })
            .await?;
        }
        if is_ic
            && let Some(warehouse) = ic_warehouse
            && let Some(csv_stock) = parse_int(data.get("Stock"))
        {
            set_physical_stock_level(ctx, product_id, Some(&existing), warehouse, csv_stock)
                .await?;
        }
        summary.products_updated += 1;
        return Ok(());
    }

    // Create variant.
    let pid = product_id.to_string();
    let value_ids: Vec<String> = resolved
        .iter()
        .flat_map(|a| a.values.iter().map(|v| v.0.clone()))
        .collect();
    let managed = if is_ic { 0 } else { stock };
    let image = main_image.clone();
    let variant_id: String = ctx
        .run(|conn| {
            let sku = var_sku.clone();
            Box::pin(async move {
                let id: String = sqlx::query_scalar(
                    r#"INSERT INTO "ProductVariant"
                         (id, tenant_id, "productId", sku, price, "salePrice",
                          stock, image, "createdAt", "updatedAt")
                       VALUES (gen_random_uuid()::text,$1::uuid,$2,$3,$4,$5,$6,$7,
                         now(),now())
                       RETURNING id"#,
                )
                .bind(t)
                .bind(&pid)
                .bind(&sku)
                .bind(reg_price.map(dec))
                .bind(sale_price.map(dec))
                .bind(managed)
                .bind(&image)
                .fetch_one(&mut *conn)
                .await?;
                for av in &value_ids {
                    sqlx::query(
                        r#"INSERT INTO "ProductVariantAttributeValue"
                             (id, tenant_id, "variantId", "attributeValueId")
                           VALUES (gen_random_uuid()::text,$1::uuid,$2,$3)
                           ON CONFLICT DO NOTHING"#,
                    )
                    .bind(t)
                    .bind(&id)
                    .bind(av)
                    .execute(&mut *conn)
                    .await?;
                }
                Ok(id)
            })
        })
        .await?;
    caches.variant.insert(var_sku, variant_id.clone());

    if stock > 0
        && is_ic
        && let Some(warehouse) = ic_warehouse
    {
        set_physical_stock_level(ctx, product_id, Some(&variant_id), warehouse, stock).await?;
    }
    if let Some(image) = &main_image
        && let Some(ingested) =
            ingest_image(ctx, image, summary, errors, caches, row.row_number).await
    {
        media::sync_entity_images(ctx, "variant", &variant_id, &[ingested]).await?;
    }
    summary.variants_imported += 1;
    Ok(())
}

#[allow(clippy::too_many_arguments)]
async fn is_variant_unchanged(
    ctx: &Ctx,
    variant_id: &str,
    product_id: &str,
    reg_price: Option<f64>,
    sale_price: Option<f64>,
    managed_stock: Option<i64>,
    image: Option<&str>,
) -> SResult<bool> {
    let t = ctx.tenant;
    let vid = variant_id.to_string();
    #[allow(clippy::type_complexity)]
    let current: Option<(
        Option<rust_decimal::Decimal>,
        Option<rust_decimal::Decimal>,
        Option<i64>,
        Option<String>,
        Option<String>,
    )> = ctx
        .run(|conn| {
            Box::pin(async move {
                let r = sqlx::query_as(
                    r#"SELECT price, "salePrice", stock, image, "productId"
                       FROM "ProductVariant" WHERE tenant_id=$1::uuid AND id=$2"#,
                )
                .bind(t)
                .bind(&vid)
                .fetch_optional(&mut *conn)
                .await?;
                Ok(r)
            })
        })
        .await?;
    let Some((price, sale, stock, img, pid)) = current else {
        return Ok(false);
    };
    if dec_to_f64(price).unwrap_or(0.0) != reg_price.unwrap_or(0.0) {
        return Ok(false);
    }
    if dec_to_f64(sale) != sale_price {
        return Ok(false);
    }
    if let Some(ms) = managed_stock
        && stock != Some(ms)
    {
        return Ok(false);
    }
    if img.as_deref() != image {
        return Ok(false);
    }
    if pid.as_deref() != Some(product_id) {
        return Ok(false);
    }
    Ok(true)
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]
mod tests {
    use super::*;

    #[test]
    fn price_and_int_parsing() {
        assert_eq!(parse_price(Some("1,299.50")), Some(1299.5));
        assert_eq!(parse_price(Some("৳ 500")), Some(500.0));
        assert_eq!(parse_price(Some("")), None);
        assert_eq!(parse_price(Some("abc")), None);
        assert_eq!(parse_price(Some("12.34.56")), Some(12.34));
        assert_eq!(parse_int(Some("10 pcs")), Some(10));
        assert_eq!(parse_int(Some("-3")), Some(-3));
        assert_eq!(parse_int(Some("3.9")), Some(39)); // dot stripped, Node quirk
        assert_eq!(parse_int(None), None);
    }

    #[test]
    fn categories_tags_images_brand() {
        let cats = parse_categories(Some("Men > Panjabi, Sale|Women"));
        assert_eq!(cats.len(), 3);
        assert_eq!(cats[0].name, "Panjabi");
        assert_eq!(cats[0].path, "Men > Panjabi");
        assert_eq!(parse_tags(Some("a, b,,c")), vec!["a", "b", "c"]);
        assert_eq!(parse_images(Some("u1|u2, u3")), vec!["u1", "u2", "u3"]);
        assert_eq!(parse_brand(Some("Nike, Adidas")).as_deref(), Some("Nike"));
    }

    #[test]
    fn attr_name_normalization() {
        assert_eq!(normalize_attr_name("pa_color"), "Color");
        assert_eq!(normalize_attr_name("pa_shoe-size"), "Shoe Size");
        assert_eq!(normalize_attr_name("Size"), "Size");
    }

    #[test]
    fn js_group_key_order() {
        let keys = vec![
            "ABC".to_string(),
            "10".to_string(),
            "2".to_string(),
            "01".to_string(),
        ];
        assert_eq!(js_key_order(&keys), vec!["2", "10", "ABC", "01"]);
    }

    #[test]
    fn seo_stringify_orders() {
        let meta: SeoMeta = vec![
            ("weight".into(), json!("1")),
            ("stockStatus".into(), json!("instock")),
        ];
        assert_eq!(
            seo_stringify_intended(&meta),
            "{\"weight\":\"1\",\"stockStatus\":\"instock\"}"
        );
        // jsonb order: stockStatus(11) after weight(6) by length.
        assert_eq!(
            seo_stringify_stored(&json!({"stockStatus": "instock", "weight": "1"})),
            "{\"weight\":\"1\",\"stockStatus\":\"instock\"}"
        );
    }
}
