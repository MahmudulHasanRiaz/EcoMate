//! Co-located catalog fixture tests.

#![allow(clippy::unwrap_used)]

use std::str::FromStr;

use rust_decimal::Decimal;
use serde_json::json;

use super::model::VariantPrice;
use super::rules::{
    clamp_page, clamp_per_page, duplicate_variant_sku, effective_price, is_in_stock, is_valid_slug,
    normalise_sort, slugify, strip_public_product, validate_create_product,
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
