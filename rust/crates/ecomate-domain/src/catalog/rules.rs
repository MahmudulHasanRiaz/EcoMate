//! Catalog business rules, pure and golden-testable.
//!
//! Parity evidence (main `69d487c`): product-pricing.ts
//! `computeEffectivePrice`, products.service.ts findAll (sort allowlist,
//! ids cap), stripPublicProduct (exact deleted fields), findBySlug
//! (public = ACTIVE only), dto/product.dto.ts validation.

use rust_decimal::Decimal;
use serde_json::Value;

use super::model::{ALLOWED_SORTS, AVAILABILITY_MODES, VariantPrice};

/// Slugify: lowercase, non-alphanumeric runs -> '-', trimmed.
/// Unicode alphanumeric kept (Bangla names slugify without loss).
pub fn slugify(name: &str) -> String {
    let mut out = String::with_capacity(name.len());
    let mut last_dash = true;
    for ch in name.chars() {
        if ch.is_alphanumeric() {
            out.extend(ch.to_lowercase());
            last_dash = false;
        } else if !last_dash {
            out.push('-');
            last_dash = true;
        }
    }
    while out.ends_with('-') {
        out.pop();
    }
    out
}

/// Smart-normalize an explicit slug (Boss 2026-12-31): lowercase,
/// space/special runs -> '-', collapsed, edge dashes trimmed.
/// Garbage-only input falls back to slugifying `fallback` (name).
pub fn normalize_slug(raw: &str, fallback: &str) -> String {
    let slug = slugify(raw);
    if slug.is_empty() {
        slugify(fallback)
    } else {
        slug
    }
}

/// Slug shape accepted by catalog writes.
pub fn is_valid_slug(slug: &str) -> bool {
    !slug.is_empty()
        && slug.len() <= 255
        && slug
            .chars()
            .all(|c| c.is_alphanumeric() || c == '-' || c == '_')
        && !slug.starts_with('-')
        && !slug.ends_with('-')
}

/// Node computeEffectivePrice, exact: variable + priced variants ->
/// min over variants of (salePrice ?? price) where > 0; else
/// salePrice ?? basePrice, missing collapses to 0.
pub fn effective_price(
    product_type: Option<&str>,
    base_price: Option<Decimal>,
    sale_price: Option<Decimal>,
    variants: &[VariantPrice],
) -> Decimal {
    if product_type == Some("variable") && !variants.is_empty() {
        let min = variants
            .iter()
            .filter_map(|v| v.sale_price.or(v.price))
            .filter(|p| *p > Decimal::ZERO)
            .min();
        if let Some(min) = min {
            return min;
        }
    }
    sale_price.or(base_price).unwrap_or(Decimal::ZERO)
}

/// First duplicate or empty variant SKU, if any.
pub fn duplicate_variant_sku<'a>(skus: impl Iterator<Item = &'a str>) -> Option<&'a str> {
    let mut seen = std::collections::HashSet::new();
    skus.into_iter()
        .find(|sku| sku.trim().is_empty() || !seen.insert(*sku))
}

/// In-stock visibility from availability mode + managed quantity.
pub fn is_in_stock(mode: Option<&str>, managed_qty: Option<i64>, reserved: i64) -> bool {
    match mode {
        Some("ALWAYS_IN_STOCK") => true,
        Some("ALWAYS_OUT_OF_STOCK") => false,
        _ => managed_qty.unwrap_or(0) - reserved > 0,
    }
}

/// Node stripPublicProduct: exact field deletions, product + variants.
pub fn strip_public_product(p: &mut Value) {
    const DROP: [&str; 6] = [
        "standardCost",
        "managedStockQuantity",
        "reservedStock",
        "warehouseId",
        "defaultBinLocationId",
        "_count",
    ];
    const DROP_VARIANT: [&str; 6] = [
        "standardCost",
        "managedStockQuantity",
        "reservedStock",
        "warehouseId",
        "binLocationId",
        "_count",
    ];
    if let Some(obj) = p.as_object_mut() {
        for k in DROP {
            obj.remove(k);
        }
        if let Some(variants) = obj.get_mut("variants").and_then(Value::as_array_mut) {
            for v in variants {
                if let Some(vo) = v.as_object_mut() {
                    for k in DROP_VARIANT {
                        vo.remove(k);
                    }
                }
            }
        }
    }
}

/// Node: unknown sort/order silently dropped (not an error).
/// Returns (sort, ascending).
pub fn normalise_sort<'a>(sort: Option<&'a str>, order: Option<&str>) -> (Option<&'a str>, bool) {
    (
        sort.filter(|s| ALLOWED_SORTS.contains(s)),
        order == Some("asc"),
    )
}

/// Per-page clamp (default 20, max 100; exact Node clamp labelled
/// unknown until golden pass).
pub fn clamp_per_page(per_page: Option<i64>) -> i64 {
    per_page.unwrap_or(20).clamp(1, 100)
}

/// Page clamp: Node `page > 0 ? floor : 1`.
pub fn clamp_page(page: Option<i64>) -> i64 {
    page.filter(|p| *p > 0).unwrap_or(1)
}

/// Create-product validation mirroring CreateProductDto /
/// class-validator default message shapes.
pub fn validate_create_product(body: &Value) -> Vec<String> {
    let mut errs = Vec::new();
    if body
        .get("name")
        .and_then(Value::as_str)
        .map(str::trim)
        .unwrap_or("")
        .is_empty()
    {
        errs.push("name should not be empty".to_string());
    }
    if body
        .get("slug")
        .and_then(Value::as_str)
        .map(str::trim)
        .unwrap_or("")
        .is_empty()
    {
        errs.push("slug should not be empty".to_string());
    }
    if body.get("basePrice").and_then(Value::as_f64).is_none() {
        errs.push("basePrice must be a number conforming to the specified constraints".into());
    }
    if let Some(mode) = body.get("availabilityMode").and_then(Value::as_str)
        && !AVAILABILITY_MODES.contains(&mode)
    {
        errs.push(format!(
            "availabilityMode must be one of the following values: {}",
            AVAILABILITY_MODES.join(", ")
        ));
    }
    if let Some(w) = body.get("weightGram").and_then(Value::as_i64)
        && w < 1
    {
        errs.push("weightGram must not be less than 1".to_string());
    }
    errs
}

/// Build category tree (Node buildTree): roots are parentId null or
/// parent absent from set; children nested under `children`, input
/// order preserved. Orphan/cycle-safe: visited set prevents loops.
pub fn build_category_tree(rows: Vec<Value>) -> Vec<Value> {
    use std::collections::{HashMap, HashSet};
    let ids: HashSet<String> = rows
        .iter()
        .filter_map(|r| r.get("id").and_then(Value::as_str).map(str::to_string))
        .collect();
    let mut children: HashMap<String, Vec<Value>> = HashMap::new();
    let mut roots = Vec::new();
    for row in rows {
        match row.get("parentId").and_then(Value::as_str) {
            Some(p) if ids.contains(p) => children.entry(p.to_string()).or_default().push(row),
            _ => roots.push(row),
        }
    }
    fn attach(
        node: &mut Value,
        children: &mut std::collections::HashMap<String, Vec<Value>>,
        seen: &mut std::collections::HashSet<String>,
    ) {
        let Some(id) = node.get("id").and_then(Value::as_str).map(str::to_string) else {
            return;
        };
        if !seen.insert(id.clone()) {
            return;
        }
        if let Some(kids) = children.remove(&id) {
            let mut kids = kids;
            for k in &mut kids {
                attach(k, children, seen);
            }
            if let Some(obj) = node.as_object_mut() {
                obj.insert("children".into(), Value::Array(kids));
            }
        } else if let Some(obj) = node.as_object_mut() {
            obj.insert("children".into(), Value::Array(vec![]));
        }
    }
    let mut seen = HashSet::new();
    for r in &mut roots {
        attach(r, &mut children, &mut seen);
    }
    roots
}

/// Cartesian product of attribute value groups (Node cartesian).
pub fn cartesian<T: Clone>(groups: &[Vec<T>]) -> Vec<Vec<T>> {
    groups.iter().fold(vec![Vec::new()], |acc, group| {
        acc.iter()
            .flat_map(|prefix| {
                group.iter().map(move |item| {
                    let mut next = prefix.clone();
                    next.push(item.clone());
                    next
                })
            })
            .collect()
    })
}

/// Generated variant SKU (Node generateVariants exact):
/// `{productSku|PRD}-{values joined ' / ', spaces->'-', '/'->'_', upper}`.
pub fn generated_variant_sku(product_sku: Option<&str>, values: &[&str]) -> String {
    let joined = values.join(" / ");
    format!(
        "{}-{}",
        product_sku.filter(|s| !s.is_empty()).unwrap_or("PRD"),
        joined.replace(' ', "-").replace('/', "_").to_uppercase()
    )
}

/// Publish-draft validation (Node publishDraft messages, in order).
/// Returns first error message, if any.
pub fn publish_draft_error(
    name: &str,
    base_price: Decimal,
    sale_price: Option<Decimal>,
    product_type: Option<&str>,
    variant_count: usize,
) -> Option<&'static str> {
    if name.trim().is_empty() || name.trim() == "Untitled Draft" {
        return Some("Product name is required before publishing");
    }
    if base_price <= Decimal::ZERO {
        return Some("A positive base price is required before publishing");
    }
    if let Some(sale) = sale_price
        && sale > base_price
    {
        return Some("Sale price cannot exceed the base price before publishing");
    }
    if product_type == Some("variable") && variant_count == 0 {
        return Some("A variable product needs at least one variant before publishing");
    }
    None
}
