//! Store flags, identity and sync-scope rules (Node store-flags.ts,
//! store-identity.ts, store-sync-scope.ts — ported 1:1).

use std::collections::HashMap;

use serde_json::Value;
use sha2::{Digest, Sha256};

use super::model::{
    OrderSyncSkipReason, ProductImportSkipReason, ProductSyncSkipReason,
    STORE_WEBHOOK_MAX_BODY_BYTES_DEFAULT, StoreSyncDirections, StoreSyncScope, SyncDirection,
};

/// Env lookup seam: Node `Record<string, string | undefined>`.
pub type Env<'a> = &'a HashMap<String, String>;

/// Kill-switch semantics: only explicit 'false' disables; missing or
/// garbage counts as ON (typo can never silently kill sync).
pub fn is_flag_on(env: Env<'_>, flag: &str) -> bool {
    env.get(flag).map(String::as_str) != Some("false")
}

/// Master kill-switch: no store sync work of any kind when off.
pub fn stores_enabled(env: Env<'_>) -> bool {
    is_flag_on(env, "THIRD_PARTY_STORES_ENABLED") && is_flag_on(env, "store_sync_enabled")
}

/// Product sync nested under master.
pub fn product_sync_enabled(env: Env<'_>) -> bool {
    stores_enabled(env) && is_flag_on(env, "store_product_sync_enabled")
}

/// Product import is FAIL-CLOSED (explicit 'true' required): import
/// creates catalog data, never on by accident.
pub fn product_import_enabled(env: Env<'_>) -> bool {
    product_sync_enabled(env)
        && env.get("store_product_import_enabled").map(String::as_str) == Some("true")
}

/// Order sync nested under master.
pub fn order_sync_enabled(env: Env<'_>) -> bool {
    stores_enabled(env) && is_flag_on(env, "store_order_sync_enabled")
}

/// Order-status push nested under order sync.
pub fn order_push_enabled(env: Env<'_>) -> bool {
    order_sync_enabled(env) && is_flag_on(env, "store_order_push_enabled")
}

/// Stock sync nested under master.
pub fn stock_sync_enabled(env: Env<'_>) -> bool {
    stores_enabled(env) && is_flag_on(env, "store_stock_sync_enabled")
}

/// Reconcile nested under master.
pub fn reconcile_enabled(env: Env<'_>) -> bool {
    stores_enabled(env) && is_flag_on(env, "store_reconcile_enabled")
}

/// Reconcile widening nested under reconcile.
pub fn reconcile_widening_enabled(env: Env<'_>) -> bool {
    reconcile_enabled(env) && is_flag_on(env, "store_reconcile_widening_enabled")
}

/// Stock audit nested under master.
pub fn stock_audit_enabled(env: Env<'_>) -> bool {
    stores_enabled(env) && is_flag_on(env, "store_stock_audit_enabled")
}

/// BR-24: external-store tracking dispatch, fail-closed.
pub fn external_store_tracking_enabled(env: Env<'_>) -> bool {
    env.get("tracking_send_external_store_orders")
        .map(String::as_str)
        == Some("true")
}

/// Webhook body cap: finite positive number floored, else default.
pub fn store_webhook_max_body_bytes(env: Env<'_>) -> u64 {
    match env.get("store_webhook_max_body_bytes") {
        Some(raw) => match raw.parse::<f64>() {
            Ok(n) if n.is_finite() && n > 0.0 => n.floor() as u64,
            _ => STORE_WEBHOOK_MAX_BODY_BYTES_DEFAULT,
        },
        None => STORE_WEBHOOK_MAX_BODY_BYTES_DEFAULT,
    }
}

/// Domain normalisation (Node normaliseDomain): trim, lowercase,
/// strip scheme + www., cut path/query/port.
pub fn normalise_domain(domain: Option<&str>) -> Option<String> {
    let domain = domain?;
    if domain.is_empty() {
        return None;
    }
    let mut d = domain.trim().to_lowercase();
    if let Some(rest) = d.strip_prefix("https://") {
        d = rest.to_string();
    } else if let Some(rest) = d.strip_prefix("http://") {
        d = rest.to_string();
    }
    if let Some(rest) = d.strip_prefix("www.") {
        d = rest.to_string();
    }
    let d = d
        .split('/')
        .next()
        .unwrap_or("")
        .split('?')
        .next()
        .unwrap_or("")
        .split(':')
        .next()
        .unwrap_or("")
        .trim()
        .to_string();
    if d.is_empty() { None } else { Some(d) }
}

/// identityFingerprint = sha256(kind|providerStoreId|normalisedDomain)
/// hex (Node store-identity.ts). Reconnect reuses the same Store row.
pub fn identity_fingerprint(
    kind: &str,
    provider_store_id: Option<&str>,
    domain: Option<&str>,
) -> String {
    let parts = [
        kind.to_string(),
        provider_store_id.unwrap_or("").trim().to_string(),
        normalise_domain(domain).unwrap_or_default(),
    ];
    let digest = Sha256::digest(parts.join("|").as_bytes());
    digest.iter().map(|b| format!("{b:02x}")).collect()
}

/// Parse `settings.syncScope` tolerantly: non-object / non-boolean
/// yields unset (enabled). Only explicit boolean false disables.
pub fn read_sync_scope(settings: Option<&Value>) -> StoreSyncScope {
    let mut out = StoreSyncScope::default();
    let Some(scope) = settings
        .and_then(Value::as_object)
        .and_then(|s| s.get("syncScope"))
        .and_then(Value::as_object)
    else {
        return out;
    };
    out.products = scope.get("products").and_then(Value::as_bool);
    out.orders = scope.get("orders").and_then(Value::as_bool);
    out.stock = scope.get("stock").and_then(Value::as_bool);
    out
}

/// Parse `settings.syncDirection` over preview defaults.
pub fn read_sync_direction(settings: Option<&Value>) -> StoreSyncDirections {
    let mut out = StoreSyncDirections::default();
    let Some(dir) = settings
        .and_then(Value::as_object)
        .and_then(|s| s.get("syncDirection"))
        .and_then(Value::as_object)
    else {
        return out;
    };
    let get = |k: &str| {
        dir.get(k)
            .and_then(Value::as_str)
            .and_then(SyncDirection::parse)
    };
    if let Some(v) = get("products") {
        out.products = v;
    }
    if let Some(v) = get("orders") {
        out.orders = v;
    }
    if let Some(v) = get("stock") {
        out.stock = v;
    }
    out
}

/// Why order sync is off, or None when allowed. Missing store =
/// allowed (fail open: lookup failure never suppresses orders).
pub fn order_sync_skip_reason(
    store: Option<(Option<bool>, Option<&Value>)>,
) -> Option<OrderSyncSkipReason> {
    let (auto_sync, settings) = store?;
    if auto_sync == Some(false) {
        return Some(OrderSyncSkipReason::AutoSyncDisabled);
    }
    if read_sync_scope(settings).orders == Some(false) {
        return Some(OrderSyncSkipReason::OrderSyncScopeDisabled);
    }
    if !read_sync_direction(settings).orders.can_pull() {
        return Some(OrderSyncSkipReason::OrderSyncDirectionDisabled);
    }
    None
}

/// True when webhook/reconcile order ingest is allowed.
pub fn is_order_sync_allowed(store: Option<(Option<bool>, Option<&Value>)>) -> bool {
    order_sync_skip_reason(store).is_none()
}

/// Why product import (pull) is off, or None when allowed.
pub fn product_import_skip_reason(settings: Option<&Value>) -> Option<ProductImportSkipReason> {
    if read_sync_scope(settings).products == Some(false) {
        return Some(ProductImportSkipReason::ProductSyncScopeDisabled);
    }
    if !read_sync_direction(settings).products.can_pull() {
        return Some(ProductImportSkipReason::ProductSyncDirectionDisabled);
    }
    None
}

/// Why product sync (push) is off, or None when allowed. Missing
/// store = allowed (fail open, same as orders).
pub fn product_sync_skip_reason(
    store: Option<(Option<bool>, Option<&Value>)>,
) -> Option<ProductSyncSkipReason> {
    let (auto_sync, settings) = store?;
    if auto_sync == Some(false) {
        return Some(ProductSyncSkipReason::AutoSyncDisabled);
    }
    if read_sync_scope(settings).products == Some(false) {
        return Some(ProductSyncSkipReason::ProductSyncScopeDisabled);
    }
    if !read_sync_direction(settings).products.can_push() {
        return Some(ProductSyncSkipReason::ProductSyncDirectionDisabled);
    }
    None
}
