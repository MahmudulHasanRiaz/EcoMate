//! Feature entitlement check — Node `FeatureFlagsService.canUse`
//! (`packages/feature-flags`, main `69d487c`) over the tenant
//! registry snapshot's feature set.
//!
//! A child feature is usable only when the feature itself AND every
//! catalogue prerequisite (DEPENDENCY_MAP, transitively) are held.
//! `*` satisfies all EXCEPT explicit-only `store_migration`.
//! Unknown keys declare no prerequisites and stay flat. A dependency
//! cycle fails closed.

use std::collections::HashSet;

use super::feature_catalogue::{DEPENDENCY_MAP, FEATURE_KEYS};

/// Explicit-only keys `*` never satisfies (Boss 2026-12-21).
pub const EXPLICIT_ONLY: &[&str] = &["store_migration"];

/// Direct catalogue prerequisites of `feature` (empty when none).
pub fn dependencies_of(feature: &str) -> &'static [&'static str] {
    DEPENDENCY_MAP
        .iter()
        .find(|(key, _)| *key == feature)
        .map(|(_, deps)| *deps)
        .unwrap_or(&[])
}

/// True when `feature` is a catalogue key.
pub fn is_catalogue_feature(feature: &str) -> bool {
    FEATURE_KEYS.contains(&feature)
}

/// Node `canUse`: held set is the tenant's entitlement snapshot.
pub fn can_use(held: &HashSet<String>, feature: &str) -> bool {
    can_use_with_ancestors(held, feature, &mut Vec::new())
}

/// Legacy umbrella keys still present on some plan snapshots
/// (Billing lists them, the catalogue split them into micros).
/// `courier_integration` = every courier provider + the courier
/// module; holding any provider also holds the module key the
/// credentials routes require (`admin_courier`) — otherwise a
/// plan that includes couriers errors "not in your plan" on the
/// Courier settings page (audit cycle-10).
pub const COURIER_PROVIDERS: &[&str] = &[
    "courier_steadfast",
    "courier_pathao",
    "courier_redx",
    "courier_carrybee",
];

fn held_via_alias(held: &HashSet<String>, feature: &str) -> bool {
    // Add-on/module slug grants (admin-hr) satisfy the micro key.
    if held.contains(&feature.replace('_', "-")) {
        return true;
    }
    if feature == "admin_stores"
        && held.contains("storefront")
        && held.iter().any(|h| h.contains('-'))
    {
        return true;
    }
    // Unified Inbox umbrella covers every channel micro plus the
    // EcoMate Website live-chat widget micro: website chat is sold
    // as Unified Inbox + EcoMate Website, never as a separate
    // add-on, so the umbrella must satisfy storefront_live_chat
    // too (its catalogue deps still require storefront + inbox).
    if (feature.starts_with("inbox_") || feature == "storefront_live_chat")
        && (held.contains("admin-unified-inbox") || held.contains("unified-inbox"))
    {
        return true;
    }
    if held.contains("courier_integration")
        && (feature == "admin_courier" || COURIER_PROVIDERS.contains(&feature))
    {
        return true;
    }
    feature == "admin_courier" && COURIER_PROVIDERS.iter().any(|p| held.contains(*p))
}

/// Expand umbrella aliases into micros for entitlement reporting
/// (entitlements/me), so nav/route gates see the same truth Billing
/// lists. Order-preserving, deduped.
pub fn expand_aliases(features: &[String]) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    for f in features {
        if !out.contains(f) {
            out.push(f.clone());
        }
    }
    for f in features {
        let key = f.replace('-', "_");
        if f.contains('-') && is_catalogue_feature(&key) && !out.contains(&key) {
            out.push(key.clone());
            let mut stack = vec![key];
            while let Some(cur) = stack.pop() {
                for dep in dependencies_of(&cur) {
                    if !out.iter().any(|x| x == dep) {
                        out.push(dep.to_string());
                        stack.push(dep.to_string());
                    }
                }
            }
        }
        if f == "admin-unified-inbox" || f == "unified-inbox" {
            for extra in [
                "inbox_facebook",
                "inbox_instagram",
                "inbox_whatsapp",
                "inbox_tiktok",
                "inbox_website_chat",
                "storefront_live_chat",
            ] {
                if !out.iter().any(|x| x == extra) {
                    out.push(extra.to_string());
                }
            }
        }
    }
    if features.iter().any(|f| f == "courier_integration") {
        for extra in COURIER_PROVIDERS.iter().chain(["admin_courier"].iter()) {
            if !out.iter().any(|f| f == extra) {
                out.push(extra.to_string());
            }
        }
    } else if COURIER_PROVIDERS
        .iter()
        .any(|p| features.iter().any(|f| f == p))
        && !out.iter().any(|f| f == "admin_courier")
    {
        out.push("admin_courier".to_string());
    }
    out
}

fn can_use_with_ancestors(held: &HashSet<String>, feature: &str, path: &mut Vec<String>) -> bool {
    if held.contains("*") && !EXPLICIT_ONLY.contains(&feature) {
        return true;
    }
    if !held.contains(feature) && !held_via_alias(held, feature) {
        return false;
    }
    if path.iter().any(|p| p == feature) {
        return false; // dependency cycle: fail closed
    }
    path.push(feature.to_string());
    let ok = dependencies_of(feature)
        .iter()
        .all(|dep| can_use_with_ancestors(held, dep, path));
    path.pop();
    ok
}

/// Node `TenantEntitlementsService.getActiveFeatures`: only usable
/// features are reported, so a dependency-orphan child (parent
/// missing) never shows as active while `can_use` denies it — the
/// dashboard hides it instead of rendering a locked option. `*`
/// is kept raw (Node `canUse('*')` is true, and `*` satisfies every
/// prerequisite except explicit-only `store_migration`, which is
/// listed only when explicitly held). The system tenant's inbox
/// grant is unioned in as the Node backstop for a registry payload
/// that omits a channel key. No record features + non-system = []
/// (fail closed, as the guard treats it; Node's non-production
/// dev-wildcard `['*']` is not reproduced here).
pub fn active_features(features: Option<&[String]>, is_system: bool) -> Vec<String> {
    let Some(features) = features else {
        return if is_system {
            ecomate_domain::tenancy::SYSTEM_TENANT_INBOX_FEATURES
                .iter()
                .map(|f| f.to_string())
                .collect()
        } else {
            Vec::new()
        };
    };
    let mut active: Vec<String> = expand_aliases(features);
    if is_system {
        // Node dedupes the whole union via Set, order-preserving.
        let mut seen: HashSet<String> = HashSet::new();
        active.retain(|f| seen.insert(f.clone()));
        for f in ecomate_domain::tenancy::SYSTEM_TENANT_INBOX_FEATURES {
            if seen.insert(f.to_string()) {
                active.push(f.to_string());
            }
        }
    }
    validate_dependencies(&active)
}

/// Node `validateDependencies`: iteratively drop features whose
/// prerequisites are unmet (`*` passes through untouched).
pub fn validate_dependencies(features: &[String]) -> Vec<String> {
    if features.iter().any(|f| f == "*") {
        return features.to_vec();
    }
    let mut result: Vec<String> = features.to_vec();
    loop {
        let current: HashSet<&str> = result.iter().map(String::as_str).collect();
        let next: Vec<String> = result
            .iter()
            .filter(|f| dependencies_of(f).iter().all(|d| current.contains(d)))
            .cloned()
            .collect();
        if next.len() == result.len() {
            return next;
        }
        result = next;
    }
}

#[cfg(test)]
mod alias_tests {
    use super::*;

    fn held(features: &[&str]) -> HashSet<String> {
        features.iter().map(|f| f.to_string()).collect()
    }

    #[test]
    fn courier_integration_umbrella_grants_providers_and_module() {
        let h = held(&["courier_integration", "admin_products", "admin_orders"]);
        assert!(can_use(&h, "admin_courier"));
        assert!(can_use(&h, "courier_steadfast"));
        assert!(can_use(&h, "courier_pathao"));
        assert!(!can_use(&h, "gateway_bkash"));
    }

    #[test]
    fn provider_alone_grants_admin_courier_module() {
        let h = held(&["courier_redx", "admin_products", "admin_orders"]);
        assert!(can_use(&h, "admin_courier"));
        assert!(!can_use(&h, "courier_pathao"));
    }

    #[test]
    fn expand_aliases_reports_micros() {
        let out = expand_aliases(&["courier_integration".to_string()]);
        assert!(out.iter().any(|f| f == "courier_steadfast"));
        assert!(out.iter().any(|f| f == "admin_courier"));
        let out = expand_aliases(&["courier_redx".to_string()]);
        assert!(out.iter().any(|f| f == "admin_courier"));
        assert!(!out.iter().any(|f| f == "courier_pathao"));
    }

    #[test]
    fn unified_inbox_umbrella_grants_website_live_chat_widget() {
        // Boss defect 2026-12-28: Features Test Store held Unified
        // Inbox + EcoMate Website yet the chat widget never showed
        // because storefront_live_chat was missing from expansion.
        let h = held(&["admin-unified-inbox", "storefront"]);
        assert!(can_use(&h, "inbox_website_chat"));
        assert!(can_use(&h, "storefront_live_chat"));
        let out = expand_aliases(&[
            "admin-unified-inbox".to_string(),
            "storefront".to_string(),
        ]);
        assert!(out.iter().any(|f| f == "storefront_live_chat"));
        // No EcoMate Website: deps fail closed, widget stays hidden.
        let h = held(&["admin-unified-inbox"]);
        assert!(!can_use(&h, "inbox_website_chat"));
        assert!(!can_use(&h, "storefront_live_chat"));
        // No Unified Inbox: hidden too.
        let h = held(&["storefront"]);
        assert!(!can_use(&h, "storefront_live_chat"));
    }
}
