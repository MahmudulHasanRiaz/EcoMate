//! Internal surface shapes + pure registry assembly rules.
//! Node: internal.controller registry() + internal.drizzle.ts.

/// System-tenant synthetic inbox features (Node exact list).
pub const SYSTEM_FEATURES: [&str; 7] = [
    "admin_unified_inbox",
    "storefront",
    "inbox_facebook",
    "inbox_instagram",
    "inbox_whatsapp",
    "inbox_tiktok",
    "inbox_website_chat",
];

/// Reserved slugs never resolve (tenant-host.ts list).
pub const RESERVED_SLUGS: [&str; 13] = [
    "www", "api", "saas", "console", "admin", "app", "status", "docs", "mail", "webhooks", "cname",
    "support", "blog",
];

/// Feature union: plan ∪ add-ons ∪ unlocks, order-preserving,
/// then per-tenant overrides applied last (disabled removes
/// even plan/add-on grants, enabled adds beyond the plan —
/// tenant_features::dto). Payment-pending -> empty (Boss
/// 2026-12-14 whole-tenant gate; overrides never resurrect a
/// payment-pending tenant). System tenant adds synthetic
/// inbox set before overrides, so an operator can still
/// disable a synthetic feature for the system tenant.
pub fn effective_features(
    plan: &[String],
    addons: &[String],
    unlocks: &[String],
    payment_pending: bool,
    is_system: bool,
    overrides: &crate::tenant_features::dto::FeatureOverrides,
) -> Vec<String> {
    if payment_pending {
        return Vec::new();
    }
    let mut out: Vec<String> = Vec::new();
    for f in plan.iter().chain(addons).chain(unlocks) {
        if !out.contains(f) {
            out.push(f.clone());
        }
    }
    if is_system {
        for f in SYSTEM_FEATURES {
            if !out.iter().any(|x| x == f) {
                out.push(f.to_string());
            }
        }
    }
    // Overrides last; apply_overrides also prunes dependency
    // orphans (granted without prerequisite — guard canUse
    // would deny it, so it must not reach the tenant
    // snapshot/dashboard either; it reappears once the
    // prerequisite is granted).
    crate::tenant_features::dto::apply_overrides(out, overrides)
}

/// Host classification for resolve-host (simplified Node
/// classifyResolveHost: base-domain slug vs custom; full domain
/// config sync is the labelled remaining slice).
#[derive(Debug, PartialEq, Eq)]
pub enum HostKind {
    /// Tenant slug subdomain.
    Slug(String),
    /// Custom domain host.
    Custom(String),
    /// Platform/reserved/unknown: 404, no oracle.
    Unknown,
}

/// Classify a Host header value against primary base domain.
pub fn classify_host(raw: &str, primary_domain: &str) -> HostKind {
    let host = raw
        .trim()
        .to_lowercase()
        .split('/')
        .next()
        .unwrap_or("")
        .split(':')
        .next()
        .unwrap_or("")
        .to_string();
    if host.is_empty() || host == primary_domain {
        return HostKind::Unknown;
    }
    if let Some(slug) = host.strip_suffix(&format!(".{primary_domain}")) {
        if slug.contains('.') || RESERVED_SLUGS.contains(&slug) {
            return HostKind::Unknown;
        }
        return HostKind::Slug(slug.to_string());
    }
    HostKind::Custom(host)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn v(items: &[&str]) -> Vec<String> {
        items.iter().map(|s| s.to_string()).collect()
    }

    fn no_overrides() -> crate::tenant_features::dto::FeatureOverrides {
        crate::tenant_features::dto::FeatureOverrides::default()
    }

    #[test]
    fn payment_pending_gets_no_features() {
        assert!(
            effective_features(&v(&["storefront"]), &[], &[], true, false, &no_overrides())
                .is_empty()
        );
    }

    #[test]
    fn union_and_system_set() {
        let f = effective_features(
            &v(&["a", "b"]),
            &v(&["b", "c"]),
            &v(&["d"]),
            false,
            false,
            &no_overrides(),
        );
        assert_eq!(f, v(&["a", "b", "c", "d"]));
        let f = effective_features(&[], &[], &[], false, true, &no_overrides());
        assert!(f.contains(&"admin_unified_inbox".to_string()));
    }

    #[test]
    fn orphan_child_pruned_until_parent_granted() {
        // Add-on grants admin_coupons, plan lacks prerequisites.
        let f = effective_features(
            &v(&["admin_orders"]),
            &v(&["admin_coupons"]),
            &[],
            false,
            false,
            &no_overrides(),
        );
        assert_eq!(f, v(&["admin_orders"]));
        let f = effective_features(
            &v(&["admin_products", "admin_orders"]),
            &v(&["admin_coupons"]),
            &v(&["store_migration"]),
            false,
            false,
            &no_overrides(),
        );
        assert_eq!(
            f,
            v(&[
                "admin_products",
                "admin_orders",
                "admin_coupons",
                "store_migration"
            ])
        );
        // Plan '*' satisfies prerequisites: child survives.
        let f = effective_features(
            &v(&["*"]),
            &v(&["admin_coupons"]),
            &[],
            false,
            false,
            &no_overrides(),
        );
        assert_eq!(f, v(&["*", "admin_coupons"]));
    }

    #[test]
    fn overrides_applied_last() {
        use crate::tenant_features::dto::FeatureOverrides;
        let overrides = FeatureOverrides {
            enabled: v(&["admin_hr"]),
            disabled: v(&["admin_coupons"]),
        };
        let f = effective_features(
            &v(&["admin_products", "admin_orders", "admin_coupons"]),
            &[],
            &[],
            false,
            false,
            &overrides,
        );
        assert_eq!(f, v(&["admin_products", "admin_orders", "admin_hr"]));
        // Payment-pending stays empty even with enabled overrides.
        assert!(effective_features(&[], &[], &[], true, false, &overrides).is_empty());
    }

    #[test]
    fn host_classification() {
        assert_eq!(
            classify_host("Shop.EcoMate.bd:443", "ecomate.bd"),
            HostKind::Slug("shop".into())
        );
        assert_eq!(
            classify_host("www.ecomate.bd", "ecomate.bd"),
            HostKind::Unknown
        );
        assert_eq!(
            classify_host("shop.example.com", "ecomate.bd"),
            HostKind::Custom("shop.example.com".into())
        );
    }
}
