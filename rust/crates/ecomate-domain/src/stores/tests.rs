//! Golden tests from Node store-flags/identity/sync-scope semantics.
#![allow(clippy::panic, clippy::expect_used, clippy::unwrap_used)]

use std::collections::HashMap;

use serde_json::json;

use super::model::{OrderSyncSkipReason, StoreStatus, SyncDirection};
use super::model::{ProductImportSkipReason, ProductSyncSkipReason};
use super::rules::{
    identity_fingerprint, is_flag_on, normalise_domain, order_sync_skip_reason,
    product_import_enabled, product_import_skip_reason, product_sync_skip_reason,
    read_sync_direction, store_webhook_max_body_bytes, stores_enabled,
};

fn env(pairs: &[(&str, &str)]) -> HashMap<String, String> {
    pairs
        .iter()
        .map(|(k, v)| (k.to_string(), v.to_string()))
        .collect()
}

#[test]
fn flag_kill_switch_only_explicit_false_disables() {
    assert!(is_flag_on(&env(&[]), "store_sync_enabled"));
    assert!(is_flag_on(
        &env(&[("store_sync_enabled", "TRUE")]),
        "store_sync_enabled"
    ));
    assert!(is_flag_on(
        &env(&[("store_sync_enabled", "garbage")]),
        "store_sync_enabled"
    ));
    assert!(!is_flag_on(
        &env(&[("store_sync_enabled", "false")]),
        "store_sync_enabled"
    ));
    assert!(stores_enabled(&env(&[])));
    assert!(!stores_enabled(&env(&[(
        "THIRD_PARTY_STORES_ENABLED",
        "false"
    )])));
}

#[test]
fn product_import_fail_closed() {
    assert!(!product_import_enabled(&env(&[])));
    assert!(product_import_enabled(&env(&[(
        "store_product_import_enabled",
        "true"
    )])));
    // Master off kills it even when explicitly true.
    assert!(!product_import_enabled(&env(&[
        ("store_product_import_enabled", "true"),
        ("store_sync_enabled", "false"),
    ])));
}

#[test]
fn webhook_body_cap() {
    assert_eq!(store_webhook_max_body_bytes(&env(&[])), 256 * 1024);
    assert_eq!(
        store_webhook_max_body_bytes(&env(&[("store_webhook_max_body_bytes", "1024.9")])),
        1024
    );
    assert_eq!(
        store_webhook_max_body_bytes(&env(&[("store_webhook_max_body_bytes", "-5")])),
        256 * 1024
    );
    assert_eq!(
        store_webhook_max_body_bytes(&env(&[("store_webhook_max_body_bytes", "abc")])),
        256 * 1024
    );
}

#[test]
fn domain_normalisation_and_fingerprint() {
    assert_eq!(
        normalise_domain(Some("HTTPS://www.Shop.Example.com:8443/path?x=1")).as_deref(),
        Some("shop.example.com")
    );
    assert_eq!(normalise_domain(Some("  ")), None);
    assert_eq!(normalise_domain(None), None);
    // sha256("SHOPIFY|123|shop.example.com") pinned via Node recipe.
    let fp = identity_fingerprint("SHOPIFY", Some(" 123 "), Some("www.shop.example.com"));
    assert_eq!(fp.len(), 64);
    assert_eq!(
        fp,
        identity_fingerprint("SHOPIFY", Some("123"), Some("https://shop.example.com/"))
    );
    assert_ne!(
        fp,
        identity_fingerprint("WOOCOMMERCE", Some("123"), Some("shop.example.com"))
    );
}

#[test]
fn sync_scope_skip_reasons() {
    // Missing store fails open.
    assert_eq!(order_sync_skip_reason(None), None);
    assert_eq!(
        order_sync_skip_reason(Some((Some(false), None))),
        Some(OrderSyncSkipReason::AutoSyncDisabled)
    );
    let settings = json!({"syncScope": {"orders": false}});
    assert_eq!(
        order_sync_skip_reason(Some((None, Some(&settings)))),
        Some(OrderSyncSkipReason::OrderSyncScopeDisabled)
    );
    let settings = json!({"syncDirection": {"orders": "push"}});
    assert_eq!(
        order_sync_skip_reason(Some((None, Some(&settings)))),
        Some(OrderSyncSkipReason::OrderSyncDirectionDisabled)
    );
    // Non-boolean scope value = unset = enabled.
    let settings = json!({"syncScope": {"orders": "false"}});
    assert_eq!(order_sync_skip_reason(Some((None, Some(&settings)))), None);
}

#[test]
fn product_skip_reasons_and_direction_defaults() {
    let dirs = read_sync_direction(None);
    assert_eq!(dirs.products, SyncDirection::Both);
    assert_eq!(dirs.orders, SyncDirection::Pull);
    assert_eq!(dirs.stock, SyncDirection::Both);

    let settings = json!({"syncDirection": {"products": "push"}});
    // Import is a pull; push-only direction blocks it.
    assert_eq!(
        product_import_skip_reason(Some(&settings)),
        Some(ProductImportSkipReason::ProductSyncDirectionDisabled)
    );
    let settings = json!({"syncDirection": {"products": "pull"}});
    assert_eq!(
        product_sync_skip_reason(Some((None, Some(&settings)))),
        Some(ProductSyncSkipReason::ProductSyncDirectionDisabled)
    );
    assert_eq!(product_sync_skip_reason(None), None);
}

#[test]
fn store_status_transitions() {
    assert!(StoreStatus::Pending.can_transition_to(StoreStatus::Connected));
    assert!(StoreStatus::Connected.can_transition_to(StoreStatus::Disconnected));
    assert!(StoreStatus::Disconnected.can_transition_to(StoreStatus::Connected));
    assert!(!StoreStatus::Connected.can_transition_to(StoreStatus::Pending));
    assert_eq!(
        StoreStatus::parse("CONNECTED"),
        Some(StoreStatus::Connected)
    );
    assert_eq!(StoreStatus::parse("connected"), None);
}
