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
/// Normalize stored feature grants: add-on/module slugs
/// (admin-hr, pos-system, admin-unified-inbox…) and legacy
/// umbrellas expand to catalogue micros + prerequisites.
/// Root of ZAMMAM HR gate: registry carried the add-on slug,
/// guard required admin_hr, so an all-add-ons tenant was gated.
pub fn normalize_grants(grants: &[String]) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    let push = |out: &mut Vec<String>, k: &str| {
        if !out.iter().any(|x| x == k) {
            out.push(k.to_string());
        }
    };
    for g in grants {
        push(&mut out, g);
        let slug = g.to_lowercase();
        let key = slug.replace('-', "_");
        let expanded: &[&str] = match slug.as_str() {
            "storefront" => &["storefront", "admin_stores"],
            "admin-unified-inbox" | "unified-inbox" => &[
                "admin_unified_inbox",
                "inbox_facebook",
                "inbox_instagram",
                "inbox_whatsapp",
                "inbox_tiktok",
                "inbox_website_chat",
                // Website live-chat widget micro: sold as Unified
                // Inbox + EcoMate Website, no separate add-on.
                // Pruned by apply_overrides when storefront absent.
                "storefront_live_chat",
            ],
            "courier-integration" | "courier_integration" => &[
                "admin_courier",
                "courier_steadfast",
                "courier_pathao",
                "courier_redx",
                "courier_carrybee",
            ],
            _ => &[],
        };
        for k in expanded {
            push(&mut out, k);
        }
        if crate::plans::catalogue::FEATURE_KEYS.contains(&key.as_str()) {
            push(&mut out, &key);
            // Module slug grant implies prerequisites (admin-hr-careers -> admin_hr).
            if slug.contains('-') {
                let mut stack = vec![key.clone()];
                while let Some(cur) = stack.pop() {
                    for (k, deps) in crate::plans::catalogue::DEPENDENCY_MAP {
                        if *k == cur {
                            for d in *deps {
                                push(&mut out, d);
                                stack.push(d.to_string());
                            }
                        }
                    }
                }
            }
        }
    }
    out
}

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
    let normalized = normalize_grants(&[plan, addons, unlocks].concat());
    for f in normalized.iter() {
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
    fn addon_slug_grants_expand_to_micros() {
        let f = effective_features(
            &[],
            &v(&[
                "admin-hr",
                "admin-hr-careers",
                "admin-unified-inbox",
                "pos-system",
            ]),
            &[],
            false,
            false,
            &no_overrides(),
        );
        for k in [
            "admin_hr",
            "admin_hr_careers",
            "admin_unified_inbox",
            "inbox_whatsapp",
            "pos_system",
        ] {
            assert!(f.iter().any(|x| x == k), "missing {k}: {f:?}");
        }
        // No EcoMate Website grant: website-chat micros prune out.
        assert!(!f.iter().any(|x| x == "inbox_website_chat"), "{f:?}");
        assert!(!f.iter().any(|x| x == "storefront_live_chat"), "{f:?}");
    }

    #[test]
    fn unified_inbox_plus_website_grants_live_chat_widget() {
        // Boss defect 2026-12-28: Features Test Store (Unified
        // Inbox + EcoMate Website) had no chat widget because the
        // umbrella expansion omitted storefront_live_chat.
        let f = effective_features(
            &[],
            &v(&["storefront", "admin-unified-inbox"]),
            &[],
            false,
            false,
            &no_overrides(),
        );
        for k in ["inbox_website_chat", "storefront_live_chat"] {
            assert!(f.iter().any(|x| x == k), "missing {k}: {f:?}");
        }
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

