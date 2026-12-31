//! Co-located catalog fixture tests.

#![allow(clippy::unwrap_used)]

use std::str::FromStr;

use rust_decimal::Decimal;
use serde_json::json;

use super::model::VariantPrice;
use super::rules::{
    build_category_tree, cartesian, clamp_page, clamp_per_page, duplicate_variant_sku,
    effective_price, generated_variant_sku, is_in_stock, is_valid_slug, normalise_sort,
    normalize_slug, publish_draft_error, slugify, strip_public_product, validate_create_product,
};

fn d(s: &str) -> Option<Decimal> {
    Some(Decimal::from_str(s).unwrap())
}

fn vp(price: Option<Decimal>, sale: Option<Decimal>) -> VariantPrice {
    VariantPrice {
        price,
        sale_price: sale,
    }
}

#[test]
fn slug_rules() {
    assert_eq!(slugify("Panjabi  Club -- Eid!"), "panjabi-club-eid");
    assert_eq!(slugify("  --A-- "), "a");
    assert!(is_valid_slug("eid-panjabi_2"));
    assert!(!is_valid_slug("-bad"));
    assert!(!is_valid_slug("has space"));
}

#[test]
fn normalize_slug_smart() {
    // Boss 2026-12-31: capitals/spaces/parentheses saved raw broke
    // the storefront view; explicit slugs normalize smartly.
    assert_eq!(
        normalize_slug("  Premium Panjabi (Eid 2026)!! ", "fallback"),
        "premium-panjabi-eid-2026"
    );
    assert_eq!(normalize_slug("A__B  --  C", "fallback"), "a-b-c");
    assert_eq!(
        normalize_slug("---already-good---", "fallback"),
        "already-good"
    );
    // Garbage-only explicit slug falls back to the name.
    assert_eq!(normalize_slug("!!!", "Nice Shirt"), "nice-shirt");
    assert_eq!(normalize_slug("", "Nice Shirt"), "nice-shirt");
}

#[test]
fn effective_price_matches_node() {
    assert_eq!(
        effective_price(
            Some("variable"),
            d("1000"),
            None,
            &[vp(d("900"), d("800")), vp(d("700"), None), vp(d("0"), None)]
        ),
        Decimal::from_str("700").unwrap()
    );
    assert_eq!(
        effective_price(Some("variable"), d("1000"), d("850"), &[vp(None, None)]),
        Decimal::from_str("850").unwrap()
    );
    assert_eq!(
        effective_price(Some("simple"), d("1000"), None, &[]),
        Decimal::from_str("1000").unwrap()
    );
    assert_eq!(effective_price(None, None, None, &[]), Decimal::ZERO);
}

#[test]
fn variant_sku_and_stock() {
    assert_eq!(
        duplicate_variant_sku(["A", "B", "A"].into_iter()),
        Some("A")
    );
    assert_eq!(duplicate_variant_sku(["A", "B"].into_iter()), None);
    assert!(is_in_stock(Some("ALWAYS_IN_STOCK"), Some(0), 0));
    assert!(!is_in_stock(Some("ALWAYS_OUT_OF_STOCK"), Some(9), 0));
    assert!(!is_in_stock(Some("MANAGED_STOCK"), Some(2), 2));
    assert!(is_in_stock(None, Some(3), 1));
}

#[test]
fn strip_public_exact_fields() {
    let mut p = json!({"id":"1","standardCost":5,"managedStockQuantity":3,
        "reservedStock":1,"warehouseId":"w","defaultBinLocationId":"b","_count":{},
        "basePrice":100,"variants":[{"sku":"A","standardCost":4,"binLocationId":"x","price":90}]});
    strip_public_product(&mut p);
    assert_eq!(p["basePrice"], 100);
    assert!(p.get("standardCost").is_none() && p.get("warehouseId").is_none());
    assert!(p["variants"][0].get("standardCost").is_none());
    assert_eq!(p["variants"][0]["price"], 90);
}

#[test]
fn sort_pagination_validation() {
    assert_eq!(
        normalise_sort(Some("price"), Some("asc")),
        (Some("price"), true)
    );
    assert_eq!(normalise_sort(Some("evil;DROP"), Some("x")), (None, false));
    assert_eq!(clamp_per_page(Some(500)), 100);
    assert_eq!(clamp_page(Some(0)), 1);
    let errs = validate_create_product(&json!({"name":"","slug":"","availabilityMode":"X"}));
    assert_eq!(errs.len(), 4);
    assert!(validate_create_product(&json!({"name":"A","slug":"a","basePrice":10})).is_empty());
}

#[test]
fn category_tree_nests_and_orphans_become_roots() {
    let rows = vec![
        serde_json::json!({"id":"a","parentId":null}),
        serde_json::json!({"id":"b","parentId":"a"}),
        serde_json::json!({"id":"c","parentId":"missing"}),
        serde_json::json!({"id":"d","parentId":"b"}),
    ];
    let tree = build_category_tree(rows);
    assert_eq!(tree.len(), 2);
    assert_eq!(tree[0]["children"][0]["id"], "b");
    assert_eq!(tree[0]["children"][0]["children"][0]["id"], "d");
    assert_eq!(tree[1]["id"], "c");
}

#[test]
fn variant_generation_rules() {
    let combos = cartesian(&[vec!["Red", "Blue"], vec!["S", "M"]]);
    assert_eq!(combos.len(), 4);
    assert_eq!(
        generated_variant_sku(Some("TEE"), &["Red", "XL"]),
        "TEE-RED-_-XL"
    );
    assert_eq!(
        generated_variant_sku(None, &["Dark Green"]),
        "PRD-DARK-GREEN"
    );
    assert_eq!(
        publish_draft_error(
            "Untitled Draft",
            Decimal::from(100),
            None,
            Some("simple"),
            0
        ),
        Some("Product name is required before publishing")
    );
    assert_eq!(
        publish_draft_error(
            "Tee",
            Decimal::from(100),
            Some(Decimal::from(120)),
            Some("simple"),
            0
        ),
        Some("Sale price cannot exceed the base price before publishing")
    );
    assert_eq!(
        publish_draft_error("Tee", Decimal::from(100), None, Some("variable"), 0),
        Some("A variable product needs at least one variant before publishing")
    );
    assert_eq!(
        publish_draft_error("Tee", Decimal::from(100), None, Some("simple"), 0),
        None
    );
}
