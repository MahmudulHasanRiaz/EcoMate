//! Internal surface shapes + pure registry assembly rules.
//! Node: internal.controller registry() + internal.drizzle.ts.

use serde_json::{Value, json};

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

/// Feature union: plan ∪ add-ons ∪ unlocks, order-preserving.
/// Payment-pending -> empty (Boss 2026-12-14 whole-tenant gate).
/// System tenant adds synthetic inbox set.
pub fn effective_features(
    plan: &[String],
    addons: &[String],
    unlocks: &[String],
    payment_pending: bool,
    is_system: bool,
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
    out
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

/// Registry record assembly from repo row parts (Node field order).
#[allow(clippy::too_many_arguments)]
pub fn registry_record(
    base: &Value,
    hosts: Vec<String>,
    main_host: Option<String>,
    redirect_hosts: Vec<String>,
    features: Vec<String>,
    limits: Value,
) -> Value {
    let is_system = base["isSystem"].as_bool().unwrap_or(false);
    let plan = if !base["planName"].is_null() {
        json!({ "name": base["planName"], "features": features, "limits": limits })
    } else if is_system {
        json!({ "name": "EcoMate Support", "features": features, "limits": limits })
    } else {
        Value::Null
    };
    json!({
        "id": base["id"], "slug": base["slug"], "name": base["name"],
        "status": base["status"], "isSystem": is_system,
        "trialEndsAt": base["trialEndsAt"],
        "graceEndsAt": base["graceEndsAt"],
        "hosts": hosts, "mainHost": main_host,
        "redirectHosts": redirect_hosts,
        "subscription": base["subscription"],
        "plan": plan,
        // Remaining computation slices (pricing/billing lanes):
        // blockedAreas, quotaState, trustedPostpaid, effectivePricing.
        "blockedAreas": [],
        "quotaState": Value::Null,
        "trustedPostpaid": Value::Null,
        "effectivePricing": Value::Null,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn v(items: &[&str]) -> Vec<String> {
        items.iter().map(|s| s.to_string()).collect()
    }

    #[test]
    fn payment_pending_gets_no_features() {
        assert!(effective_features(&v(&["storefront"]), &[], &[], true, false).is_empty());
    }

    #[test]
    fn union_and_system_set() {
        let f = effective_features(&v(&["a", "b"]), &v(&["b", "c"]), &v(&["d"]), false, false);
        assert_eq!(f, v(&["a", "b", "c", "d"]));
        let f = effective_features(&[], &[], &[], false, true);
        assert!(f.contains(&"admin_unified_inbox".to_string()));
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
