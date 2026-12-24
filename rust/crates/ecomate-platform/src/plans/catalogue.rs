//! Feature catalogue copied from Node main (shared-types feature-catalogue; same extraction as ecomate-api guard). Explicit-only: store_migration.
//! The duplicate in ecomate-api guard is pinned by the sync test below.

pub(crate) const EXPLICIT_ONLY: &[&str] = &["store_migration"];

pub(crate) const FEATURE_KEYS: &[&str] = &[
    "storefront",
    "storefront_order_tracking",
    "storefront_flying_cart",
    "storefront_reviews",
    "storefront_wishlist",
    "storefront_referral",
    "offline_conversion",
    "integration_ga4",
    "integration_tiktok",
    "integration_meta",
    "integration_google_ads",
    "integration_clarity",
    "admin_products",
    "admin_orders",
    "admin_customers",
    "admin_brands",
    "admin_settings",
    "admin_media",
    "admin_users",
    "admin_access_presets",
    "admin_coupons",
    "admin_discount_campaigns",
    "admin_checkout_leads",
    "admin_size_charts",
    "admin_combos",
    "admin_import_products",
    "admin_price_tags",
    "admin_suppliers",
    "admin_purchases",
    "admin_order_import",
    "admin_expenses",
    "admin_payments",
    "admin_refunds",
    "admin_accounting",
    "admin_financial_periods",
    "admin_payroll",
    "admin_employees",
    "admin_tasks",
    "admin_hr",
    "admin_hr_careers",
    "admin_email_campaigns",
    "admin_landing_pages",
    "admin_landing_custom_code",
    "admin_cms",
    "admin_product_feeds",
    "feed_meta",
    "feed_google",
    "feed_tiktok",
    "marketing_attribution",
    "attribution_meta",
    "attribution_google",
    "attribution_tiktok",
    "admin_unified_inbox",
    "inbox_facebook",
    "inbox_instagram",
    "inbox_whatsapp",
    "inbox_tiktok",
    "inbox_website_chat",
    "storefront_live_chat",
    "admin_inventory",
    "admin_advanced_inventory",
    "admin_warehouses",
    "admin_inventory_valuation",
    "admin_dispatch",
    "admin_packing",
    "admin_barcode_search",
    "admin_incomplete_orders",
    "admin_global_search",
    "admin_tracking",
    "courier_steadfast",
    "courier_pathao",
    "courier_redx",
    "courier_carrybee",
    "admin_courier_settlement",
    "admin_courier",
    "multiple_courier_accounts",
    "gateway_bkash",
    "gateway_nagad",
    "gateway_rocket",
    "gateway_sslcommerz",
    "gateway_surjopay",
    "gateway_aamarpay",
    "gateway_manual",
    "gateway_cod",
    "gateway_piprapay",
    "admin_notifications",
    "admin_blocking",
    "admin_analytics",
    "admin_activity_logs",
    "pos_system",
    "smtp_server",
    "s3_storage",
    "db_backup",
    "store_migration",
    "custom_domain",
    "admin_stores",
    "admin_woocommerce_stores",
    "admin_shopify_stores",
    "admin_custom_stores",
    "two_factor_auth",
];

/// (feature, direct prerequisites) for keys with dependencies.
pub(crate) const DEPENDENCY_MAP: &[(&str, &[&str])] = &[
    ("storefront_order_tracking", &["storefront"]),
    ("storefront_flying_cart", &["storefront"]),
    ("storefront_reviews", &["storefront"]),
    ("storefront_wishlist", &["storefront"]),
    ("storefront_referral", &["storefront"]),
    ("admin_brands", &["admin_products"]),
    ("admin_coupons", &["admin_products", "admin_orders"]),
    ("admin_discount_campaigns", &["admin_coupons"]),
    ("admin_checkout_leads", &["admin_orders"]),
    ("admin_size_charts", &["admin_products"]),
    ("admin_combos", &["admin_products"]),
    ("admin_import_products", &["admin_products"]),
    ("admin_price_tags", &["admin_products"]),
    ("admin_suppliers", &["admin_products"]),
    ("admin_purchases", &["admin_suppliers", "admin_inventory"]),
    ("admin_order_import", &["admin_orders"]),
    ("admin_payments", &["admin_orders"]),
    ("admin_refunds", &["admin_orders"]),
    ("admin_financial_periods", &["admin_accounting"]),
    ("admin_hr_careers", &["admin_hr"]),
    ("admin_landing_custom_code", &["admin_landing_pages"]),
    ("admin_product_feeds", &["admin_products"]),
    ("feed_meta", &["admin_product_feeds"]),
    ("feed_google", &["admin_product_feeds"]),
    ("feed_tiktok", &["admin_product_feeds"]),
    ("attribution_meta", &["marketing_attribution"]),
    ("attribution_google", &["marketing_attribution"]),
    ("attribution_tiktok", &["marketing_attribution"]),
    ("inbox_facebook", &["admin_unified_inbox"]),
    ("inbox_instagram", &["admin_unified_inbox"]),
    ("inbox_whatsapp", &["admin_unified_inbox"]),
    ("inbox_tiktok", &["admin_unified_inbox"]),
    ("inbox_website_chat", &["admin_unified_inbox", "storefront"]),
    (
        "storefront_live_chat",
        &["storefront", "admin_unified_inbox"],
    ),
    ("admin_inventory", &["admin_products"]),
    ("admin_advanced_inventory", &["admin_inventory"]),
    ("admin_warehouses", &["admin_inventory"]),
    ("admin_inventory_valuation", &["admin_inventory"]),
    ("admin_dispatch", &["admin_products", "admin_orders"]),
    ("admin_packing", &["admin_orders"]),
    ("admin_barcode_search", &["admin_products"]),
    ("admin_incomplete_orders", &["admin_orders"]),
    ("courier_steadfast", &["admin_products", "admin_orders"]),
    ("courier_pathao", &["admin_products", "admin_orders"]),
    ("courier_redx", &["admin_products", "admin_orders"]),
    ("courier_carrybee", &["admin_products", "admin_orders"]),
    (
        "admin_courier_settlement",
        &["admin_accounting", "admin_orders"],
    ),
    ("admin_courier", &["admin_orders"]),
    ("multiple_courier_accounts", &["admin_courier"]),
    ("pos_system", &["admin_products"]),
    ("admin_stores", &["admin_products", "admin_orders"]),
    (
        "admin_woocommerce_stores",
        &["admin_products", "admin_orders"],
    ),
    ("admin_shopify_stores", &["admin_products", "admin_orders"]),
    ("admin_custom_stores", &["admin_products", "admin_orders"]),
];

/// Direct catalogue prerequisites of `feature` (empty when none).
pub(crate) fn dependencies_of(feature: &str) -> &'static [&'static str] {
    DEPENDENCY_MAP
        .iter()
        .find(|(key, _)| *key == feature)
        .map(|(_, deps)| *deps)
        .unwrap_or(&[])
}

/// Validate a per-subscription feature grant (add-on features,
/// FEATURE_UNLOCK effect): every key must be a catalogue key.
/// `*` is plan-only and never a grant. Explicit-only keys
/// (store_migration) ARE allowed here — per-subscription unlock
/// is their only channel (plans reject them). Closure is NOT
/// asserted: prerequisites may come from the plan or another
/// add-on; orphans are pruned at registry union (prune_orphans).
pub(crate) fn validate_grant_features(features: &[String], context: &str) -> Result<(), String> {
    let mut unknown: Vec<&str> = Vec::new();
    for key in features {
        if !FEATURE_KEYS.contains(&key.as_str()) && !unknown.contains(&key.as_str()) {
            unknown.push(key);
        }
    }
    if unknown.is_empty() {
        Ok(())
    } else {
        Err(format!(
            "{context} contains unknown feature key(s): {}. Pick from the feature catalogue.",
            unknown.join(", ")
        ))
    }
}

/// Node validateDependencies over an effective union: iteratively
/// drop features whose prerequisites are unmet, so an orphan
/// child granted without its parent never reaches the tenant
/// snapshot (dashboard would show it, guard canUse denies it).
/// `*` passes through untouched (it satisfies every prerequisite
/// except explicit-only, which has none). Unknown keys declare
/// no prerequisites and stay flat (guard parity).
pub(crate) fn prune_orphans(features: Vec<String>) -> Vec<String> {
    if features.iter().any(|f| f == "*") {
        return features;
    }
    let mut result = features;
    loop {
        let held: std::collections::HashSet<&str> = result.iter().map(String::as_str).collect();
        let next: Vec<String> = result
            .iter()
            .filter(|f| dependencies_of(f).iter().all(|d| held.contains(d)))
            .cloned()
            .collect();
        if next.len() == result.len() {
            return next;
        }
        result = next;
    }
}

#[cfg(test)]
#[allow(clippy::expect_used)]
mod tests {
    use super::*;

    fn quoted_tokens(src: &str) -> Vec<String> {
        let mut out = Vec::new();
        let mut rest = src;
        while let Some(start) = rest.find('"') {
            let after = &rest[start + 1..];
            let Some(end) = after.find('"') else { break };
            out.push(after[..end].to_string());
            rest = &after[end + 1..];
        }
        out
    }

    /// The catalogue is duplicated in ecomate-api guard (neither
    /// crate depends on the other). Pin keys + dependency map
    /// token-for-token so the copies cannot drift silently.
    #[test]
    fn catalogue_in_sync_with_ecomate_api_guard() {
        let api = include_str!("../../../ecomate-api/src/guard/feature_catalogue.rs");
        let api_features = include_str!("../../../ecomate-api/src/guard/features.rs");
        assert!(
            api_features.contains(r#"EXPLICIT_ONLY: &[&str] = &["store_migration"]"#),
            "ecomate-api EXPLICIT_ONLY drifted from platform catalogue"
        );
        // This file's tokens, minus the EXPLICIT_ONLY entry the
        // api catalogue file does not carry, must equal the api
        // file's tokens in order (FEATURE_KEYS then DEPENDENCY_MAP).
        let mut mine = quoted_tokens(include_str!("catalogue.rs"));
        // Test-module string literals are not catalogue data.
        let test_at = mine
            .iter()
            .position(|t| t == "store_migration")
            .expect("explicit-only token");
        mine.remove(test_at);
        let catalogue_len = FEATURE_KEYS.len()
            + DEPENDENCY_MAP
                .iter()
                .map(|(_, deps)| 1 + deps.len())
                .sum::<usize>();
        mine.truncate(catalogue_len);
        assert_eq!(mine, quoted_tokens(api));
    }

    #[test]
    fn catalogue_internally_consistent() {
        assert_eq!(FEATURE_KEYS.len(), 100);
        let mut seen = std::collections::HashSet::new();
        for key in FEATURE_KEYS {
            assert!(seen.insert(key), "duplicate key {key}");
        }
        for (key, deps) in DEPENDENCY_MAP {
            assert!(FEATURE_KEYS.contains(key), "dep owner {key} unknown");
            for dep in *deps {
                assert!(FEATURE_KEYS.contains(dep), "dep {dep} unknown");
                assert_ne!(key, dep);
            }
        }
        for key in EXPLICIT_ONLY {
            assert!(FEATURE_KEYS.contains(key));
            assert!(dependencies_of(key).is_empty());
        }
    }

    #[test]
    fn grant_validation_and_prune() {
        let v = |xs: &[&str]| xs.iter().map(|s| s.to_string()).collect::<Vec<_>>();
        assert!(validate_grant_features(&v(&["admin_coupons"]), "Add-on").is_ok());
        assert!(validate_grant_features(&v(&["store_migration"]), "Add-on").is_ok());
        assert!(validate_grant_features(&v(&["*"]), "Add-on").is_err());
        assert!(validate_grant_features(&v(&["nope"]), "Add-on").is_err());
        // Orphan child pruned, parent later present keeps it,
        // transitive orphan chain collapses, * and unknown pass.
        assert_eq!(prune_orphans(v(&["admin_coupons"])), Vec::<String>::new());
        assert_eq!(
            prune_orphans(v(&["admin_products", "admin_orders", "admin_coupons"])),
            v(&["admin_products", "admin_orders", "admin_coupons"])
        );
        assert_eq!(
            prune_orphans(v(&["admin_discount_campaigns", "admin_coupons"])),
            Vec::<String>::new()
        );
        assert_eq!(
            prune_orphans(v(&["*", "admin_coupons"])),
            v(&["*", "admin_coupons"])
        );
        assert_eq!(prune_orphans(v(&["legacy_key"])), v(&["legacy_key"]));
    }
}
