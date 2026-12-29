//! Tenant resolution + entitlement gate decisions, ported 1:1 from Node
//! (apps/backend/src/tenancy/*, main 69d487c). Pure logic, no IO.
//! Design: ~/workspace/ecomate-rust-backend/TENANT-RESOLUTION.md

use std::collections::{HashMap, HashSet};

pub const RESERVED_SLUGS: &[&str] = &[
    "www", "api", "saas", "console", "admin", "app", "status", "docs", "mail", "webhooks", "cname",
    "support", "blog",
];

pub fn normalise_host(host: &str) -> String {
    let mut h = host.trim().to_lowercase();
    for scheme in ["https://", "http://"] {
        if let Some(rest) = h.strip_prefix(scheme) {
            h = rest.to_string();
            break;
        }
    }
    if let Some(idx) = h.find('/') {
        h.truncate(idx);
    }
    if let Some(idx) = h.rfind(':')
        && h[idx + 1..].chars().all(|c| c.is_ascii_digit())
        && idx + 1 < h.len()
    {
        h.truncate(idx);
    }
    h
}

pub fn normalise_domain(domain: &str) -> String {
    let h = normalise_host(domain);
    h.strip_prefix("www.").map(str::to_string).unwrap_or(h)
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PlatformHosts {
    pub landing: String,
    pub platform_admin: String,
    pub platform_api: String,
    pub webhooks: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TenantDomainConfig {
    pub primary_domain: String,
    pub base_domains: Vec<String>,
    pub custom_domain_cname: String,
    pub platform_hosts: PlatformHosts,
}

impl TenantDomainConfig {
    /// Derive from the CONFIGURED primary tenant base domain.
    /// Phase 2 domain principle: no literal domain is ever a
    /// default. An empty primary yields an empty config
    /// (fail-closed): no base domains, no platform hosts, no
    /// CNAME target — slug hosts then resolve only via an exact
    /// registry host row, never via an invented base. Platform
    /// hosts that differ from this derivation (the configured
    /// platform/app domain) arrive via the registry `domains`
    /// payload / explicit env hosts, not from a literal here.
    pub fn from_primary(primary: &str) -> Self {
        let primary_domain = normalise_domain(primary);
        if primary_domain.is_empty() {
            return Self {
                primary_domain: String::new(),
                base_domains: Vec::new(),
                custom_domain_cname: String::new(),
                platform_hosts: PlatformHosts {
                    landing: String::new(),
                    platform_admin: String::new(),
                    platform_api: String::new(),
                    webhooks: String::new(),
                },
            };
        }
        Self {
            platform_hosts: PlatformHosts {
                landing: format!("www.{primary_domain}"),
                platform_admin: format!("console.{primary_domain}"),
                platform_api: format!("api.{primary_domain}"),
                webhooks: format!("api.{primary_domain}"),
            },
            custom_domain_cname: format!("cname.{primary_domain}"),
            base_domains: vec![primary_domain.clone()],
            primary_domain,
        }
    }

    /// True when a primary base domain is configured. Callers
    /// that need a base (provisioning a subdomain, building a
    /// tenant URL) must fail closed when this is false.
    pub fn is_configured(&self) -> bool {
        !self.primary_domain.is_empty()
    }
}

/// Public origin for a website canonical host, or None when the
/// host is not a bare public hostname. Payment callback/return
/// URLs and cache revalidation derive from the resolved
/// website's canonical host through this — never from a single
/// deployment-wide APP_URL/STOREFRONT_URL.
pub fn website_origin(canonical_host: Option<&str>) -> Option<String> {
    let host = normalise_host(canonical_host?);
    if host.is_empty()
        || !host.contains('.')
        || host.contains(['/', '@', ' ', '_'])
        || host == "localhost"
        || host.ends_with(".localhost")
        || host.ends_with(".local")
        || host.ends_with(".internal")
        || host.parse::<std::net::IpAddr>().is_ok()
        || !host.split('.').all(|label| {
            !label.is_empty()
                && label.len() <= 63
                && label
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b == b'-')
                && !label.starts_with('-')
                && !label.ends_with('-')
        })
    {
        return None;
    }
    Some(format!("https://{host}"))
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum HostResolution {
    Platform {
        role: &'static str,
        host: String,
    },
    Tenant {
        slug: String,
        base_domain: String,
        canonical_host: String,
        is_alias: bool,
    },
    Custom {
        host: String,
    },
    Unknown {
        host: String,
    },
}

/// Port of resolveTenantHost (tenant-host.ts).
pub fn resolve_tenant_host(raw_host: &str, config: &TenantDomainConfig) -> HostResolution {
    let host = normalise_host(raw_host);
    if host.is_empty() {
        return HostResolution::Unknown { host };
    }
    let roles: [(&'static str, &String); 4] = [
        ("landing", &config.platform_hosts.landing),
        ("platformAdmin", &config.platform_hosts.platform_admin),
        ("platformApi", &config.platform_hosts.platform_api),
        ("webhooks", &config.platform_hosts.webhooks),
    ];
    for (role, platform_host) in roles {
        if host == *platform_host {
            return HostResolution::Platform { role, host };
        }
    }
    // Legacy console alias: `saas.{app}` alongside the configured
    // `console.{app}` platform-admin host (derived, no literal).
    if let Some(app) = config
        .platform_hosts
        .platform_admin
        .strip_prefix("console.")
        && host == format!("saas.{app}")
    {
        return HostResolution::Platform {
            role: "platformAdmin",
            host,
        };
    }
    let mut matched_base = false;
    for base in &config.base_domains {
        if host == *base {
            return HostResolution::Platform {
                role: "landing",
                host,
            };
        }
        let suffix = format!(".{base}");
        let Some(slug) = host.strip_suffix(&suffix) else {
            continue;
        };
        matched_base = true;
        if slug.is_empty() || slug.contains('.') {
            continue;
        }
        if RESERVED_SLUGS.contains(&slug) {
            return HostResolution::Unknown { host };
        }
        return HostResolution::Tenant {
            canonical_host: format!("{slug}.{}", config.primary_domain),
            is_alias: base != &config.primary_domain,
            slug: slug.to_string(),
            base_domain: base.clone(),
        };
    }
    if matched_base {
        return HostResolution::Unknown { host };
    }
    if host == config.custom_domain_cname {
        return HostResolution::Platform {
            role: "platformApi",
            host,
        };
    }
    HostResolution::Custom { host }
}

/// One host bound to a website (registry `websites[].hosts[]`).
/// `role` is the Phase 1 `TenantDomain.websiteRole`
/// (PRIMARY / ALIAS / SUBDOMAIN_FALLBACK); `is_redirect` mirrors
/// the legacy TenantDomain role REDIRECT.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct WebsiteHost {
    pub host: String,
    pub role: Option<String>,
    pub is_redirect: bool,
}

/// One EcoMate Website of a tenant (Phase 1 `Website` row as
/// published in the registry payload). `main_host` is the
/// website's canonical host: verified PRIMARY domain, else the
/// configured-primary subdomain fallback, else None.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct WebsiteRecord {
    pub id: String,
    pub slug: String,
    pub name: Option<String>,
    /// ACTIVE / DISABLED / DELETED / PENDING_PAYMENT.
    pub status: String,
    pub is_default: bool,
    pub template_id: String,
    pub template_version: Option<String>,
    pub main_host: Option<String>,
    pub hosts: Vec<WebsiteHost>,
}

impl WebsiteRecord {
    pub fn is_active(&self) -> bool {
        self.status.eq_ignore_ascii_case("ACTIVE")
    }
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct TenantRecord {
    pub id: String,
    pub slug: String,
    pub name: Option<String>,
    pub status: String,
    pub hosts: Vec<String>,
    pub main_host: Option<String>,
    pub redirect_hosts: Vec<String>,
    /// Per-website identity (Phase 2). Empty when the platform
    /// registry predates Phase 1 DDL — callers then treat the
    /// tenant as one implicit default website (legacy shape).
    pub websites: Vec<WebsiteRecord>,
    pub is_system: bool,
    pub features: Option<Vec<String>>,
    pub subscription_status: Option<String>,
    /// Registry `plan.name` (Node record.planName); None = no plan.
    pub plan_name: Option<String>,
    pub grace_ends_at_ms: Option<i64>,
    pub valid_until_ms: Option<i64>,
    pub blocked_areas: Vec<String>,
    /// Plan limits from the registry payload (`plan.limits`), coerced
    /// by the caller: absent key = unlimited (Node coerceLimit).
    pub limits: Vec<(String, i64)>,
    /// Platform quota state from the registry payload (`quotaState`);
    /// `None` = no metering data (Node getQuotaState returns null).
    pub quota: Option<QuotaPlatform>,
}

/// Platform-carried quota (registry `quotaState`): included order
/// credits for the period, POS grace orders, postpaid exception.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct QuotaPlatform {
    /// Included orders; `None` = no metering, never exhausted.
    pub included: Option<i64>,
    /// POS grace orders allowed past quota end.
    pub pos_grace_orders: i64,
    /// Postpaid exception — never paused.
    pub postpaid: bool,
    /// Billing period start (epoch ms); `None` = unbounded below.
    pub period_start_ms: Option<i64>,
    /// Billing period end (epoch ms); `None` = unbounded above.
    pub period_end_ms: Option<i64>,
}

impl TenantRecord {
    /// Coerced plan limit for `key`; `None` = unlimited.
    pub fn limit(&self, key: &str) -> Option<i64> {
        self.limits.iter().find(|(k, _)| k == key).map(|(_, v)| *v)
    }

    /// Make `is_default` real and singular. Registry/DB drift
    /// (default deleted, pre-backfill tenant, duplicate flags)
    /// must never leave routing treating the first website as
    /// default while identity/branding treats it as non-default
    /// (that split served website B's identity on website A's
    /// host and shared one cache entry). The earliest live
    /// website in registry order (sortOrder, createdAt) is the
    /// default when none is flagged; extra flags are demoted.
    /// A tenant whose only website is the flagged Classic
    /// default is untouched.
    pub fn normalize_websites(&mut self) {
        let winner = self
            .websites
            .iter()
            .position(|w| w.is_default && !w.status.eq_ignore_ascii_case("DELETED"))
            .or_else(|| {
                self.websites
                    .iter()
                    .position(|w| !w.status.eq_ignore_ascii_case("DELETED"))
            });
        for (i, w) in self.websites.iter_mut().enumerate() {
            w.is_default = Some(i) == winner;
        }
    }

    /// The tenant's default website (slug hosts and legacy
    /// tenant-level surfaces resolve to it). Real flag only:
    /// callers normalize first (snapshot construction does), so
    /// a missing flag can never silently mean "first website".
    pub fn default_website(&self) -> Option<&WebsiteRecord> {
        self.websites.iter().find(|w| w.is_default)
    }

    pub fn website(&self, website_id: &str) -> Option<&WebsiteRecord> {
        self.websites.iter().find(|w| w.id == website_id)
    }

    /// Website + host binding for an exact registry host row.
    pub fn website_for_host(&self, host: &str) -> Option<(&WebsiteRecord, &WebsiteHost)> {
        let host = normalise_host(host);
        self.websites.iter().find_map(|w| {
            w.hosts
                .iter()
                .find(|h| normalise_host(&h.host) == host)
                .map(|h| (w, h))
        })
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AccessState {
    Full,
    Grace,
    PaymentPending,
    ReadOnly,
    Suspended,
}

const OPERATING_STATUSES: &[&str] = &["ACTIVE", "TRIAL", "PAST_DUE", "PAYMENT_PENDING"];

/// Port of TenantEntitlementsService.getAccessState. `now_ms` injected.
pub fn access_state(
    record: Option<&TenantRecord>,
    is_system_context: bool,
    dev_wildcard: bool,
    now_ms: i64,
) -> AccessState {
    let Some(record) = record else {
        return if is_system_context || dev_wildcard {
            AccessState::Full
        } else {
            AccessState::ReadOnly
        };
    };
    if record.is_system || is_system_context {
        return AccessState::Full;
    }
    let status = record.status.to_uppercase();
    if !status.is_empty() && !OPERATING_STATUSES.contains(&status.as_str()) {
        return AccessState::Suspended;
    }
    let sub = record
        .subscription_status
        .as_deref()
        .unwrap_or("")
        .to_uppercase();
    if matches!(sub.as_str(), "SUSPENDED" | "CANCELED" | "CANCELLED") {
        return AccessState::Suspended;
    }
    if sub == "PAYMENT_PENDING" || status == "PAYMENT_PENDING" {
        return AccessState::PaymentPending;
    }
    if matches!(sub.as_str(), "READ_ONLY" | "EXPIRED") {
        return AccessState::ReadOnly;
    }
    if sub == "PAST_DUE" {
        let until = record.grace_ends_at_ms.or(record.valid_until_ms);
        return match until {
            Some(until) if now_ms <= until => AccessState::Grace,
            _ => AccessState::ReadOnly,
        };
    }
    AccessState::Full
}

pub fn is_terminally_closed(record: Option<&TenantRecord>) -> bool {
    matches!(
        record.map(|r| r.status.to_uppercase()).as_deref(),
        Some("CANCELLED" | "DELETED")
    )
}

pub const SYSTEM_TENANT_INBOX_FEATURES: &[&str] = &[
    "admin_unified_inbox",
    "storefront",
    "inbox_facebook",
    "inbox_instagram",
    "inbox_whatsapp",
    "inbox_tiktok",
    "inbox_website_chat",
];

pub fn normalise_feature_key(key: &str) -> &str {
    match key {
        "inbox_messenger" => "inbox_facebook",
        other => other,
    }
}

/// Port of canUseWithAncestors. Dependency map injected (shared-types
/// DEPENDENCY_MAP extraction pending — see TENANT-RESOLUTION.md §7).
pub fn can_use_feature(
    record: Option<&TenantRecord>,
    is_system_context: bool,
    dev_wildcard: bool,
    dependencies: &HashMap<String, Vec<String>>,
    feature_key: &str,
) -> bool {
    fn inner(
        record: Option<&TenantRecord>,
        is_system: bool,
        dev_wildcard: bool,
        deps: &HashMap<String, Vec<String>>,
        key: &str,
        path: &mut HashSet<String>,
    ) -> bool {
        if !path.insert(key.to_string()) {
            return false; // cycle: fail closed
        }
        let result = (|| {
            if let Some(children) = deps.get(key) {
                for dep in children {
                    if !inner(record, is_system, dev_wildcard, deps, dep, path) {
                        return false;
                    }
                }
            }
            if is_system && SYSTEM_TENANT_INBOX_FEATURES.contains(&key) {
                return true;
            }
            match record.and_then(|r| r.features.as_ref()) {
                Some(features) => {
                    (features.iter().any(|f| f == "*") && key != "store_migration")
                        || features.iter().any(|f| f == key)
                }
                None => dev_wildcard,
            }
        })();
        path.remove(key);
        result
    }
    let is_system = is_system_context || record.map(|r| r.is_system).unwrap_or(false);
    inner(
        record,
        is_system,
        dev_wildcard,
        dependencies,
        normalise_feature_key(feature_key),
        &mut HashSet::new(),
    )
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct QuotaSnapshot {
    pub exhausted: bool,
    pub grace_remaining: i64,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum GateDecision {
    Allow,
    Deny { code: &'static str, message: String },
}

const PAYMENT_PENDING_OPEN: &[&str] = &[
    "/auth",
    "/health",
    "/billing",
    "/subscription",
    "/entitlements",
    "/internal",
    "/metrics",
    "/tenants/resolve",
    "/settings",
    "/auth-settings",
    "/block-settings",
    "/customization",
    "/media",
    "/images",
    "/files",
    "/users/me",
    "/profile",
];

fn area_label(area: &str) -> &'static str {
    match area {
        "orders" => "order creation",
        "pos" => "POS sales",
        "storefront_checkout" => "EcoMate Website checkout",
        "products" => "product creation",
        "admin_writes" => "workspace changes",
        _ => "this action",
    }
}

pub struct GateInput<'a> {
    pub method: &'a str,
    /// Request path, may include /api prefix and query.
    pub path: &'a str,
    pub is_public: bool,
    pub skip_subscription: bool,
    pub billing_areas: &'a [&'a str],
    pub is_revenue_write: bool,
    pub quota: Option<QuotaSnapshot>,
}

/// Port of TenantSubscriptionGuard.canActivate (decision only; quota
/// fetch stays IO in the caller, exactly as Node awaits getQuotaState).
pub fn subscription_gate(
    record: Option<&TenantRecord>,
    is_system_context: bool,
    dev_wildcard: bool,
    now_ms: i64,
    input: &GateInput<'_>,
) -> GateDecision {
    let method = input.method.to_uppercase();
    let read = matches!(method.as_str(), "GET" | "HEAD" | "OPTIONS");
    let state = access_state(record, is_system_context, dev_wildcard, now_ms);

    if state == AccessState::PaymentPending {
        let raw = input.path.split('?').next().unwrap_or("");
        let path = raw
            .strip_prefix("/api/")
            .map(|p| format!("/{p}"))
            .unwrap_or_else(|| raw.to_string());
        let open = PAYMENT_PENDING_OPEN
            .iter()
            .any(|prefix| path == *prefix || path.starts_with(&format!("{prefix}/")))
            || (read && path == "/cache-purge/version");
        if open {
            return GateDecision::Allow;
        }
        return GateDecision::Deny {
            code: "PAYMENT_PENDING",
            message: if input.is_public {
                "This store is not public yet. It opens as soon as the payment is approved."
                    .to_string()
            } else {
                "Payment approval is pending. Basic setup and billing are open; this opens as soon as the payment is approved."
                    .to_string()
            },
        };
    }

    if input.skip_subscription || read {
        return GateDecision::Allow;
    }

    if input.is_revenue_write {
        if is_terminally_closed(record) {
            return GateDecision::Deny {
                code: "TENANT_ACCESS_DENIED",
                message: "This workspace is suspended. Writes are disabled until the subscription is restored.".to_string(),
            };
        }
        if input.billing_areas.contains(&"pos")
            && let Some(quota) = input.quota
            && quota.exhausted
            && quota.grace_remaining <= 0
        {
            return GateDecision::Deny {
                        code: "TENANT_ACCESS_DENIED",
                        message: "Your plan quota has ended and the POS grace orders are used up. Please clear the payment or contact the admin to continue selling.".to_string(),
                    };
        }
        return GateDecision::Allow;
    }

    if !input.billing_areas.is_empty() {
        let blocked: Vec<&str> = record
            .map(|r| {
                r.blocked_areas
                    .iter()
                    .map(String::as_str)
                    .filter(|a| *a != "orders" && *a != "storefront_checkout")
                    .collect()
            })
            .unwrap_or_default();
        if let Some(hit) = input
            .billing_areas
            .iter()
            .find(|area| blocked.contains(area))
        {
            return GateDecision::Deny {
                code: "TENANT_ACCESS_DENIED",
                message: format!(
                    "Payment required — your subscription payment is overdue. Complete the payment to resume {}.",
                    area_label(hit)
                ),
            };
        }
    }

    match state {
        AccessState::Full | AccessState::Grace => {
            if input.quota.map(|q| q.exhausted).unwrap_or(false) {
                return GateDecision::Deny {
                    code: "TENANT_ACCESS_DENIED",
                    message: "Your plan quota has ended. Please clear the payment or contact the admin to continue using the workspace.".to_string(),
                };
            }
            GateDecision::Allow
        }
        AccessState::Suspended => GateDecision::Deny {
            code: "TENANT_ACCESS_DENIED",
            message: "This workspace is suspended. Writes are disabled until the subscription is restored.".to_string(),
        },
        _ => GateDecision::Deny {
            code: "TENANT_ACCESS_DENIED",
            message: "This workspace is read-only. Writes are disabled until the subscription is restored.".to_string(),
        },
    }
}

/// Port of isPrivateIp (internal-request.ts).
pub fn is_private_ip(ip: &str) -> bool {
    let mut v = ip.trim().to_lowercase();
    if let Some(rest) = v.strip_prefix("::ffff:") {
        v = rest.to_string();
    }
    if v == "::1" || v == "localhost" {
        return true;
    }
    // Node regexes: ^fe[89ab][0-9a-f]: and ^f[cd][0-9a-f]{2}:
    let b = v.as_bytes();
    let hex = |c: u8| c.is_ascii_hexdigit();
    if b.len() >= 5
        && &v[..2] == "fe"
        && matches!(b[2], b'8' | b'9' | b'a' | b'b')
        && hex(b[3])
        && b[4] == b':'
    {
        return true;
    }
    if b.len() >= 5
        && b[0] == b'f'
        && matches!(b[1], b'c' | b'd')
        && hex(b[2])
        && hex(b[3])
        && b[4] == b':'
    {
        return true;
    }
    let parts: Vec<&str> = v.split('.').collect();
    if parts.len() != 4 {
        return false;
    }
    let nums: Option<Vec<u32>> = parts.iter().map(|p| p.parse().ok()).collect();
    let Some(n) = nums else { return false };
    if n.iter().any(|x| *x > 255) {
        return false;
    }
    n[0] == 10
        || (n[0] == 172 && (16..=31).contains(&n[1]))
        || (n[0] == 192 && n[1] == 168)
        || n[0] == 127
        || (n[0] == 169 && n[1] == 254)
}

#[cfg(test)]
#[allow(clippy::panic, clippy::expect_used, clippy::unwrap_used)]
mod tests {
    use super::*;

    fn config() -> TenantDomainConfig {
        let mut c = TenantDomainConfig::from_primary("faah.net");
        c.base_domains = vec!["faah.net".into(), "staging.faah.net".into()];
        c
    }

    fn record(status: &str, sub: Option<&str>) -> TenantRecord {
        TenantRecord {
            id: "t1".into(),
            slug: "zammam".into(),
            status: status.into(),
            subscription_status: sub.map(str::to_string),
            features: Some(vec!["admin_orders".into()]),
            ..Default::default()
        }
    }

    #[test]
    fn host_resolution_fixtures() {
        let c = config();
        assert_eq!(
            resolve_tenant_host("Zammam.FAAH.net:443", &c),
            HostResolution::Tenant {
                slug: "zammam".into(),
                base_domain: "faah.net".into(),
                canonical_host: "zammam.faah.net".into(),
                is_alias: false
            }
        );
        // staging base = alias, canonical on primary
        match resolve_tenant_host("zammam.staging.faah.net", &c) {
            HostResolution::Tenant {
                is_alias,
                canonical_host,
                ..
            } => {
                assert!(is_alias);
                assert_eq!(canonical_host, "zammam.faah.net");
            }
            other => panic!("{other:?}"),
        }
        assert!(matches!(
            resolve_tenant_host("www.faah.net", &c),
            HostResolution::Platform {
                role: "landing",
                ..
            }
        ));
        assert!(matches!(
            resolve_tenant_host("api.faah.net", &c),
            HostResolution::Unknown { .. } | HostResolution::Platform { .. }
        ));
        assert!(matches!(
            resolve_tenant_host("foo.bar.faah.net", &c),
            HostResolution::Unknown { .. }
        ));
        assert_eq!(
            resolve_tenant_host("shop.example.com", &c),
            HostResolution::Custom {
                host: "shop.example.com".into()
            }
        );
    }

    #[test]
    fn access_state_fixtures() {
        assert_eq!(
            access_state(Some(&record("ACTIVE", Some("ACTIVE"))), false, false, 0),
            AccessState::Full
        );
        assert_eq!(
            access_state(Some(&record("TRIAL", None)), false, false, 0),
            AccessState::Full
        );
        assert_eq!(
            access_state(Some(&record("PAYMENT_PENDING", None)), false, false, 0),
            AccessState::PaymentPending
        );
        assert_eq!(
            access_state(Some(&record("SUSPENDED", None)), false, false, 0),
            AccessState::Suspended
        );
        let mut past_due = record("PAST_DUE", Some("PAST_DUE"));
        past_due.grace_ends_at_ms = Some(1000);
        assert_eq!(
            access_state(Some(&past_due), false, false, 500),
            AccessState::Grace
        );
        assert_eq!(
            access_state(Some(&past_due), false, false, 1500),
            AccessState::ReadOnly
        );
        assert_eq!(access_state(None, false, false, 0), AccessState::ReadOnly);
        assert_eq!(access_state(None, true, false, 0), AccessState::Full);
    }

    #[test]
    fn payment_pending_gate_fixtures() {
        let rec = record("PAYMENT_PENDING", Some("PAYMENT_PENDING"));
        let gate = |method: &str, path: &str, public: bool| {
            subscription_gate(
                Some(&rec),
                false,
                false,
                0,
                &GateInput {
                    method,
                    path,
                    is_public: public,
                    skip_subscription: true, // must NOT bypass payment-pending
                    billing_areas: &[],
                    is_revenue_write: false,
                    quota: None,
                },
            )
        };
        assert_eq!(
            gate("POST", "/api/billing/proof", false),
            GateDecision::Allow
        );
        assert_eq!(gate("GET", "/api/settings", false), GateDecision::Allow);
        match gate("GET", "/api/products", true) {
            GateDecision::Deny { code, message } => {
                assert_eq!(code, "PAYMENT_PENDING");
                assert!(message.contains("not public yet"));
            }
            other => panic!("{other:?}"),
        }
        assert!(matches!(
            gate("POST", "/api/orders", false),
            GateDecision::Deny { .. }
        ));
    }

    #[test]
    fn subscription_gate_fixtures() {
        let mut rec = record("PAST_DUE", Some("PAST_DUE"));
        rec.grace_ends_at_ms = Some(1000);
        rec.blocked_areas = vec!["products".into(), "orders".into()];
        let areas = ["products"];
        let input = GateInput {
            method: "POST",
            path: "/api/products",
            is_public: false,
            skip_subscription: false,
            billing_areas: &areas,
            is_revenue_write: false,
            quota: None,
        };
        // blocked area applies even in grace
        assert!(matches!(
            subscription_gate(Some(&rec), false, false, 500, &input),
            GateDecision::Deny {
                code: "TENANT_ACCESS_DENIED",
                ..
            }
        ));
        // reads never blocked
        let read = GateInput {
            method: "GET",
            ..GateInput {
                method: "GET",
                path: "/api/products",
                is_public: false,
                skip_subscription: false,
                billing_areas: &areas,
                is_revenue_write: false,
                quota: None,
            }
        };
        assert_eq!(
            subscription_gate(Some(&rec), false, false, 500, &read),
            GateDecision::Allow
        );
        // revenue write never blocked for unpaid (orders area filtered)
        let order_areas = ["orders"];
        let revenue = GateInput {
            method: "POST",
            path: "/api/orders",
            is_public: false,
            skip_subscription: false,
            billing_areas: &order_areas,
            is_revenue_write: true,
            quota: Some(QuotaSnapshot {
                exhausted: true,
                grace_remaining: 0,
            }),
        };
        assert_eq!(
            subscription_gate(Some(&rec), false, false, 5000, &revenue),
            GateDecision::Allow
        );
        // POS carve-out
        let pos_areas = ["pos"];
        let pos = GateInput {
            billing_areas: &pos_areas,
            ..GateInput {
                method: "POST",
                path: "/api/pos/orders",
                is_public: false,
                skip_subscription: false,
                billing_areas: &pos_areas,
                is_revenue_write: true,
                quota: Some(QuotaSnapshot {
                    exhausted: true,
                    grace_remaining: 0,
                }),
            }
        };
        assert!(matches!(
            subscription_gate(Some(&rec), false, false, 500, &pos),
            GateDecision::Deny { .. }
        ));
    }

    #[test]
    fn feature_fixtures() {
        let deps: HashMap<String, Vec<String>> = HashMap::from([(
            "inbox_facebook".to_string(),
            vec!["admin_unified_inbox".to_string()],
        )]);
        let mut rec = record("ACTIVE", None);
        rec.features = Some(vec!["inbox_facebook".into()]);
        // parent missing -> denied; alias resolves to same key
        assert!(!can_use_feature(
            Some(&rec),
            false,
            false,
            &deps,
            "inbox_messenger"
        ));
        rec.features = Some(vec!["inbox_facebook".into(), "admin_unified_inbox".into()]);
        assert!(can_use_feature(
            Some(&rec),
            false,
            false,
            &deps,
            "inbox_messenger"
        ));
        rec.features = Some(vec!["*".into()]);
        assert!(can_use_feature(
            Some(&rec),
            false,
            false,
            &deps,
            "admin_orders"
        ));
        assert!(!can_use_feature(
            Some(&rec),
            false,
            false,
            &deps,
            "store_migration"
        ));
        // system tenant inbox grant without features
        rec.features = None;
        rec.is_system = true;
        assert!(can_use_feature(
            Some(&rec),
            false,
            false,
            &HashMap::new(),
            "inbox_whatsapp"
        ));
        assert!(!can_use_feature(
            Some(&rec),
            false,
            false,
            &HashMap::new(),
            "admin_orders"
        ));
    }

    #[test]
    fn empty_primary_fails_closed_no_literal_fallback() {
        let c = TenantDomainConfig::from_primary("");
        assert!(!c.is_configured());
        assert!(c.base_domains.is_empty());
        assert!(c.custom_domain_cname.is_empty());
        assert!(c.platform_hosts.landing.is_empty());
        // A slug host on any base is NOT classified as a tenant
        // without configured bases; it can only resolve via an
        // exact registry host row (Custom path).
        assert_eq!(
            resolve_tenant_host("shop.primary.example", &c),
            HostResolution::Custom {
                host: "shop.primary.example".into()
            }
        );
        assert_eq!(
            resolve_tenant_host("shop.secondary.example", &c),
            HostResolution::Custom {
                host: "shop.secondary.example".into()
            }
        );
    }

    #[test]
    fn secondary_rename_is_config_only() {
        // Configured roles: primary + secondary (renamed) bases,
        // platform/app hosts on their own configured domain.
        let mut c = TenantDomainConfig::from_primary("primary.example");
        c.base_domains = vec!["primary.example".into(), "renamed.example".into()];
        c.platform_hosts.platform_admin = "console.app.example".into();
        c.platform_hosts.platform_api = "api.app.example".into();
        c.platform_hosts.webhooks = "api.app.example".into();
        c.platform_hosts.landing = "www.secondary.example".into();
        match resolve_tenant_host("shop.renamed.example", &c) {
            HostResolution::Tenant {
                canonical_host,
                is_alias,
                ..
            } => {
                assert!(is_alias);
                assert_eq!(canonical_host, "shop.primary.example");
            }
            other => panic!("{other:?}"),
        }
        assert!(matches!(
            resolve_tenant_host("console.app.example", &c),
            HostResolution::Platform {
                role: "platformAdmin",
                ..
            }
        ));
        assert!(matches!(
            resolve_tenant_host("saas.app.example", &c),
            HostResolution::Platform {
                role: "platformAdmin",
                ..
            }
        ));
        assert_eq!(c.custom_domain_cname, "cname.primary.example");
    }

    #[test]
    fn secondary_down_simulation_core_and_primary_custom_unaffected() {
        // Secondary DNS down simulation: the secondary base is
        // unreachable, modelled by its absence from the effective
        // config a request can arrive through. Platform core,
        // primary-subdomain and custom-domain resolution must be
        // identical with and without the secondary base; only a
        // secondary-subdomain host loses tenant classification
        // (it never reaches us when its DNS is down, and must
        // never fall back to another tenant/website).
        let mut with_secondary = TenantDomainConfig::from_primary("primary.example");
        with_secondary.base_domains = vec!["primary.example".into(), "secondary.example".into()];
        with_secondary.platform_hosts.platform_admin = "console.app.example".into();
        with_secondary.platform_hosts.platform_api = "api.app.example".into();
        with_secondary.platform_hosts.webhooks = "api.app.example".into();
        with_secondary.platform_hosts.landing = "www.secondary.example".into();

        let mut secondary_down = with_secondary.clone();
        secondary_down.base_domains = vec!["primary.example".into()];

        for host in [
            "console.app.example",
            "api.app.example",
            "shop.primary.example",
            "shop.example.com",
        ] {
            assert_eq!(
                resolve_tenant_host(host, &with_secondary),
                resolve_tenant_host(host, &secondary_down),
                "{host} must not depend on the secondary domain"
            );
        }
        // Secondary-subdomain tenant: alias to primary canonical
        // while secondary is up; unclassified (exact-row only)
        // when it is down — never another tenant.
        assert!(matches!(
            resolve_tenant_host("shop.secondary.example", &with_secondary),
            HostResolution::Tenant { is_alias: true, .. }
        ));
        assert_eq!(
            resolve_tenant_host("shop.secondary.example", &secondary_down),
            HostResolution::Custom {
                host: "shop.secondary.example".into()
            }
        );
        // CNAME target derives from configured primary either way.
        assert_eq!(secondary_down.custom_domain_cname, "cname.primary.example");
    }

    #[test]
    fn website_origin_and_record_lookup() {
        assert_eq!(
            website_origin(Some("Shop.Example.com:443")).as_deref(),
            Some("https://shop.example.com")
        );
        assert_eq!(website_origin(Some("localhost:3000")), None);
        assert_eq!(website_origin(Some("127.0.0.1")), None);
        assert_eq!(website_origin(Some("")), None);
        assert_eq!(website_origin(None), None);

        let mut rec = record("ACTIVE", None);
        rec.websites = vec![
            WebsiteRecord {
                id: "w-a".into(),
                slug: "zammam".into(),
                status: "ACTIVE".into(),
                is_default: true,
                template_id: "classic".into(),
                main_host: Some("a.example.com".into()),
                hosts: vec![WebsiteHost {
                    host: "a.example.com".into(),
                    role: Some("PRIMARY".into()),
                    is_redirect: false,
                }],
                ..Default::default()
            },
            WebsiteRecord {
                id: "w-b".into(),
                slug: "zammam-b".into(),
                status: "DISABLED".into(),
                template_id: "essential".into(),
                main_host: Some("b.example.com".into()),
                hosts: vec![WebsiteHost {
                    host: "b.example.com".into(),
                    role: Some("PRIMARY".into()),
                    is_redirect: false,
                }],
                ..Default::default()
            },
        ];
        assert_eq!(rec.default_website().map(|w| w.id.as_str()), Some("w-a"));
        let (w, h) = rec.website_for_host("B.Example.com").expect("binding");
        assert_eq!(w.id, "w-b");
        assert!(!w.is_active());
        assert_eq!(h.role.as_deref(), Some("PRIMARY"));
        assert!(rec.website_for_host("unknown.example.com").is_none());
    }

    #[test]
    fn normalize_websites_makes_default_real_and_singular() {
        let site = |id: &str, status: &str, is_default: bool| WebsiteRecord {
            id: id.into(),
            slug: id.into(),
            status: status.into(),
            is_default,
            template_id: "classic".into(),
            ..Default::default()
        };
        // No flag (drift): earliest live wins, B stays non-default.
        let mut rec = record("ACTIVE", None);
        rec.websites = vec![site("w-a", "ACTIVE", false), site("w-b", "ACTIVE", false)];
        rec.normalize_websites();
        assert_eq!(rec.default_website().map(|w| w.id.as_str()), Some("w-a"));
        assert!(!rec.websites[1].is_default);
        // Duplicate flags: first flagged live wins, rest demoted.
        rec.websites = vec![site("w-a", "ACTIVE", true), site("w-b", "ACTIVE", true)];
        rec.normalize_websites();
        assert!(rec.websites[0].is_default && !rec.websites[1].is_default);
        // Deleted flagged default never wins over a live website.
        rec.websites = vec![site("w-a", "DELETED", true), site("w-b", "ACTIVE", false)];
        rec.normalize_websites();
        assert_eq!(rec.default_website().map(|w| w.id.as_str()), Some("w-b"));
        // Classic single default: identical after normalize.
        rec.websites = vec![site("w-a", "ACTIVE", true)];
        let before = rec.websites.clone();
        rec.normalize_websites();
        assert_eq!(rec.websites, before);
        // No live website: no fake default.
        rec.websites = vec![site("w-a", "DELETED", true)];
        rec.normalize_websites();
        assert!(rec.default_website().is_none());
    }

    #[test]
    fn private_ip_fixtures() {
        assert!(is_private_ip("127.0.0.1"));
        assert!(is_private_ip("172.20.0.5"));
        assert!(!is_private_ip("172.32.0.5"));
        assert!(is_private_ip("::ffff:192.168.1.1"));
        assert!(is_private_ip("fe80::1"));
        assert!(!is_private_ip("8.8.8.8"));
    }
}
