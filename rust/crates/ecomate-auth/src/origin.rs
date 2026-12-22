//! Origin/CSRF checks + trustedOrigins + dynamic baseURL host gate.
//!
//! Evidence: BA 1.7.30 dist `api/middlewares/origin-check`,
//! `auth/trusted-origins`, `context/helpers.getTrustedOrigins`;
//! EcoMate `auth-options.ts` (disableOriginCheck:false explicit,
//! trustedOrigins fn) + `tenant-registry.ts` + `config.ts` defaults.
//!
//! Semantics replicated:
//! - Global origin middleware runs on every non-GET/OPTIONS/HEAD BA
//!   request: `validateOrigin` only when a Cookie header is present
//!   (CSRF needs ambient credentials), then callbackURL / redirectTo /
//!   errorCallbackURL / newUserCallbackURL body+query values are
//!   validated against trusted origins (relative paths allowed when
//!   safe). Form-CSRF middleware (sign-in/sign-up email) additionally
//!   forces origin validation when Sec-Fetch-* or Origin/Referer is
//!   present, and blocks cross-site navigation POSTs.
//! - Trusted origins = allowedHosts-derived `https://host` patterns
//!   (wildcards kept) ∪ EcoMate fn result: the request origin itself
//!   iff its host is in `AUTH_TRUSTED_HOSTS` (exact host or bare host)
//!   or in the live tenant registry. Never echo blindly.
//! - Dynamic baseURL: request Host must match allowedHosts (exact or
//!   `*.` wildcard) or a registry host; unknown host fails closed
//!   (Node: 500 `auth_handler_error`, process survives).

use std::collections::{HashMap, HashSet};
use std::sync::Mutex;
use std::time::Duration;

use serde_json::Value;

use crate::config::AuthConfig;
use crate::errors::AuthError;

/// Registry cache TTL (tenant-registry.ts).
pub const REGISTRY_TTL_SECS: i64 = 60;
/// Registry fetch timeout.
pub const REGISTRY_FETCH_TIMEOUT_MS: u64 = 3000;
/// Registry endpoint path on platform-api.
pub const REGISTRY_PATH: &str = "/internal/tenants/registry";

const RESERVED_TENANT_SLUGS: &[&str] = &[
    "www", "api", "saas", "console", "admin", "app", "status", "docs", "mail", "webhooks", "cname",
    "support", "blog",
];

/// Lowercase + strip `:port` (registry hosts never carry ports).
pub fn normalize_host(host: &str) -> String {
    host.trim()
        .to_lowercase()
        .split(':')
        .next()
        .unwrap_or_default()
        .to_string()
}

fn valid_hostname(host: &str) -> bool {
    !host.is_empty()
        && host.len() <= 253
        && host.split('.').all(|label| {
            !label.is_empty()
                && label
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b == b'-')
                && !label.starts_with('-')
                && !label.ends_with('-')
        })
}

/// Live base domains from registry payload `domains` section.
pub fn parse_registry_domain_bases(body: &Value) -> Vec<String> {
    let Some(domains) = body.get("domains").filter(|d| d.is_object()) else {
        return Vec::new();
    };
    let primary = domains
        .get("primaryDomain")
        .and_then(Value::as_str)
        .map(|s| s.trim().to_lowercase())
        .unwrap_or_default();
    if primary.is_empty() || !valid_hostname(&primary) {
        return Vec::new();
    }
    let mut bases = vec![primary];
    if let Some(list) = domains.get("baseDomains").and_then(Value::as_array) {
        for entry in list {
            if let Some(base) = entry.as_str().map(|s| s.trim().to_lowercase())
                && valid_hostname(&base)
                && !bases.contains(&base)
            {
                bases.push(base);
            }
        }
    }
    bases
}

/// Parse registry payload into per-tenant host sets, deriving live
/// `<slug>.<base>` hosts for known non-reserved slugs (Node parity).
pub fn parse_registry_payload(body: &Value) -> HashMap<String, HashSet<String>> {
    let mut tenants: HashMap<String, HashSet<String>> = HashMap::new();
    let mut slugs: HashMap<String, String> = HashMap::new();
    let empty = Vec::new();
    let list = body
        .get("tenants")
        .and_then(Value::as_array)
        .unwrap_or(&empty);
    for entry in list {
        let Some(id) = entry
            .get("id")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
        else {
            continue;
        };
        let Some(hosts) = entry.get("hosts").and_then(Value::as_array) else {
            continue;
        };
        let set: HashSet<String> = hosts
            .iter()
            .filter_map(Value::as_str)
            .filter(|h| !h.is_empty())
            .map(normalize_host)
            .collect();
        tenants.insert(id.to_string(), set);
        if let Some(slug) = entry.get("slug").and_then(Value::as_str) {
            slugs.insert(id.to_string(), slug.to_string());
        }
    }
    let bases = parse_registry_domain_bases(body);
    if !bases.is_empty() {
        for (id, slug) in &slugs {
            let normalized = slug.trim().to_lowercase();
            if !valid_hostname(&normalized)
                || normalized.contains('.')
                || RESERVED_TENANT_SLUGS.contains(&normalized.as_str())
            {
                continue;
            }
            if let Some(set) = tenants.get_mut(id) {
                for base in &bases {
                    set.insert(format!("{normalized}.{base}"));
                }
            }
        }
    }
    tenants
}

struct Snapshot {
    hosts: HashSet<String>,
    tenants: HashMap<String, HashSet<String>>,
    bases: Vec<String>,
    fetched_at: i64,
}

/// Tenant-registry client: 60 s cache, last-good on outage, fail
/// closed with no snapshot. Unconfigured (no platform URL) = always
/// unregistered, allowlist-only (Node Phase 1 fallback).
pub struct TenantRegistry {
    platform_api_url: String,
    internal_secret: String,
    snapshot: Mutex<Option<Snapshot>>,
}

impl TenantRegistry {
    /// New client from config.
    pub fn new(config: &AuthConfig) -> Self {
        Self {
            platform_api_url: config.platform_api_url.clone(),
            internal_secret: config.internal_secret.clone(),
            snapshot: Mutex::new(None),
        }
    }

    /// Whether registry lookups are configured at all.
    pub fn is_configured(&self) -> bool {
        !self.platform_api_url.is_empty()
    }

    fn cached_hosts(&self, now: i64) -> Option<HashSet<String>> {
        let guard = self.snapshot.lock().ok()?;
        guard
            .as_ref()
            .filter(|s| now - s.fetched_at < REGISTRY_TTL_SECS)
            .map(|s| s.hosts.clone())
    }

    fn last_good_hosts(&self) -> Option<HashSet<String>> {
        self.snapshot.lock().ok()?.as_ref().map(|s| s.hosts.clone())
    }

    async fn ensure_fresh(&self) {
        let _ = self.hosts().await;
    }

    /// Tenant/org id owning a host (social-handoff validateReturnTo).
    /// None when unconfigured, unknown, or registry unavailable.
    pub async fn tenant_id_for_host(&self, host: &str) -> Option<String> {
        if !self.is_configured() {
            return None;
        }
        self.ensure_fresh().await;
        let bare = normalize_host(host);
        let guard = self.snapshot.lock().ok()?;
        guard
            .as_ref()?
            .tenants
            .iter()
            .find_map(|(id, hosts)| hosts.contains(&bare).then(|| id.clone()))
    }

    /// Registered hosts of one tenant/org (consume host proof B).
    pub async fn hosts_for_tenant(&self, tenant_id: &str) -> Option<HashSet<String>> {
        if !self.is_configured() {
            return None;
        }
        self.ensure_fresh().await;
        let guard = self.snapshot.lock().ok()?;
        guard.as_ref()?.tenants.get(tenant_id).cloned()
    }

    /// Live primary base domain (`domains.primaryDomain`), if any.
    pub async fn primary_base_domain(&self) -> Option<String> {
        if !self.is_configured() {
            return None;
        }
        self.ensure_fresh().await;
        let guard = self.snapshot.lock().ok()?;
        guard.as_ref()?.bases.first().cloned()
    }

    /// Registered host set, refreshing when stale. Never throws.
    pub async fn hosts(&self) -> HashSet<String> {
        if !self.is_configured() {
            return HashSet::new();
        }
        let now = time::OffsetDateTime::now_utc().unix_timestamp();
        if let Some(hosts) = self.cached_hosts(now) {
            return hosts;
        }
        match self.fetch().await {
            Some((hosts, tenants, bases)) => {
                if let Ok(mut guard) = self.snapshot.lock() {
                    *guard = Some(Snapshot {
                        hosts: hosts.clone(),
                        tenants,
                        bases,
                        fetched_at: now,
                    });
                }
                hosts
            }
            None => self.last_good_hosts().unwrap_or_default(),
        }
    }

    async fn fetch(
        &self,
    ) -> Option<(
        HashSet<String>,
        HashMap<String, HashSet<String>>,
        Vec<String>,
    )> {
        let client = reqwest::Client::builder()
            .timeout(Duration::from_millis(REGISTRY_FETCH_TIMEOUT_MS))
            .build()
            .ok()?;
        let res = client
            .get(format!("{}{REGISTRY_PATH}", self.platform_api_url))
            .header("x-platform-service-token", &self.internal_secret)
            .send()
            .await
            .ok()?;
        if !res.status().is_success() {
            tracing::warn!(status = %res.status(), "auth.tenant_registry.fetch_failed");
            return None;
        }
        let body: Value = res.json().await.ok()?;
        let tenants = parse_registry_payload(&body);
        let bases = parse_registry_domain_bases(&body);
        let hosts = tenants.values().flatten().cloned().collect();
        Some((hosts, tenants, bases))
    }

    /// True iff host is a registered tenant host.
    pub async fn is_registered_host(&self, host: &str) -> bool {
        self.hosts().await.contains(&normalize_host(host))
    }
}

/// Wildcard host match: `*.faah.net` matches one-or-more-label
/// subdomains (BA wildcardMatch crosses dots), never the bare host.
pub fn host_matches_pattern(host: &str, pattern: &str) -> bool {
    let host = normalize_host(host);
    let pattern = pattern.trim().to_lowercase();
    if let Some(suffix) = pattern.strip_prefix("*.") {
        return host.len() > suffix.len() + 1 && host.ends_with(&format!(".{suffix}"));
    }
    host == pattern
}

/// Dynamic baseURL gate: Host must match allowedHosts or registry.
pub fn host_allowed(config: &AuthConfig, registry_hosts: &HashSet<String>, host: &str) -> bool {
    let bare = normalize_host(host);
    config
        .allowed_hosts
        .iter()
        .any(|p| host_matches_pattern(&bare, p))
        || registry_hosts.contains(&bare)
}

/// Origin host extraction (scheme://host[:port]/…), None if malformed.
pub fn origin_host(origin: &str) -> Option<String> {
    let rest = origin.split_once("://")?.1;
    let authority = rest.split(['/', '?', '#']).next()?;
    let authority = authority.rsplit('@').next()?;
    if authority.is_empty() {
        return None;
    }
    Some(authority.to_lowercase())
}

/// EcoMate trustedOrigins fn: origin trusted iff host in
/// AUTH_TRUSTED_HOSTS (exact host:port or bare) or registry.
pub fn origin_trusted_by_config(
    config: &AuthConfig,
    registry_hosts: &HashSet<String>,
    origin: &str,
) -> bool {
    let Some(host) = origin_host(origin) else {
        return false;
    };
    let bare = normalize_host(&host);
    config
        .trusted_hosts
        .iter()
        .any(|h| h == &host || h == &bare)
        || registry_hosts.contains(&bare)
}

/// BA `matchesOriginPattern` for the patterns EcoMate produces:
/// exact origin, `https://*.host` wildcard, bare-host wildcard, and
/// safe relative paths when allowed.
pub fn matches_origin_pattern(url: &str, pattern: &str, allow_relative: bool) -> bool {
    if url.starts_with('/') {
        return allow_relative && is_safe_relative_url(url);
    }
    if pattern.contains('*') && !pattern.contains("://") {
        return origin_host(url)
            .map(|h| host_matches_pattern(&h, pattern))
            .unwrap_or(false);
    }
    if !pattern.contains('*') {
        return origin_of(url).as_deref() == Some(pattern);
    }
    // Wildcard origin pattern, e.g. https://*.faah.net
    let (Some(url_origin), Some((pattern_scheme, pattern_host))) =
        (origin_of(url), pattern.split_once("://"))
    else {
        return false;
    };
    let Some((url_scheme, url_host)) = url_origin.split_once("://") else {
        return false;
    };
    url_scheme == pattern_scheme && host_matches_pattern(url_host, pattern_host)
}

/// `scheme://host[:port]` of a URL, lowercased scheme+host.
pub fn origin_of(url: &str) -> Option<String> {
    let (scheme, _) = url.split_once("://")?;
    let host = origin_host(url)?;
    Some(format!("{}://{host}", scheme.to_lowercase()))
}

/// BA `isSafeRelativeURL`: single leading slash, no backslash, no
/// control chars, no encoded path separators in the path.
pub fn is_safe_relative_url(value: &str) -> bool {
    if !value.starts_with('/') || value.starts_with("//") || value.contains('\\') {
        return false;
    }
    if value.bytes().any(|b| b < 0x20 || b == 0x7f) {
        return false;
    }
    let path = value.split(['?', '#']).next().unwrap_or(value);
    let lower = path.to_lowercase();
    !lower.contains("%2f") && !lower.contains("%5c")
}

/// Full trusted-origin decision for a URL (callback or origin):
/// allowedHosts-derived patterns ∪ config/registry origin trust.
pub fn is_trusted_url(
    config: &AuthConfig,
    registry_hosts: &HashSet<String>,
    url: &str,
    allow_relative: bool,
) -> bool {
    if url.starts_with('/') {
        return allow_relative && is_safe_relative_url(url);
    }
    // allowedHosts -> https://host patterns (baseProtocol https; http
    // only when configured, BA getTrustedOrigins).
    for host in &config.allowed_hosts {
        let pattern = format!("{}://{host}", config.base_protocol);
        if matches_origin_pattern(url, &pattern, false) {
            return true;
        }
        if config.base_protocol == "https"
            && matches_origin_pattern(url, &format!("http://{host}"), false)
            && is_loopback_host(&normalize_host(host))
        {
            return true;
        }
    }
    origin_trusted_by_config(config, registry_hosts, url)
}

fn is_loopback_host(host: &str) -> bool {
    host == "localhost" || host == "127.0.0.1" || host == "::1"
}

/// Headers the origin check reads.
#[derive(Default, Clone)]
pub struct OriginHeaders {
    /// Origin header.
    pub origin: Option<String>,
    /// Referer header.
    pub referer: Option<String>,
    /// Cookie header present.
    pub has_cookie: bool,
    /// Sec-Fetch-Site.
    pub sec_fetch_site: Option<String>,
    /// Sec-Fetch-Mode.
    pub sec_fetch_mode: Option<String>,
    /// Sec-Fetch-Dest.
    pub sec_fetch_dest: Option<String>,
}

/// BA `validateOrigin`: only with cookies (or forced); missing/null
/// origin with cookies = 403 MISSING_OR_NULL_ORIGIN.
pub fn validate_origin(
    config: &AuthConfig,
    registry_hosts: &HashSet<String>,
    headers: &OriginHeaders,
    force: bool,
) -> Result<(), AuthError> {
    if !force && !headers.has_cookie {
        return Ok(());
    }
    let origin_header = headers
        .origin
        .clone()
        .or_else(|| headers.referer.clone())
        .unwrap_or_default();
    if origin_header.is_empty() || origin_header == "null" {
        return Err(AuthError::forbidden(
            "MISSING_OR_NULL_ORIGIN",
            "Missing or null Origin",
        ));
    }
    if !is_trusted_url(config, registry_hosts, &origin_header, false) {
        tracing::error!(origin = %origin_header, "auth.invalid_origin");
        return Err(AuthError::forbidden("INVALID_ORIGIN", "Invalid origin"));
    }
    Ok(())
}

/// BA `validateFormCsrf` (sign-in/sign-up email): cookie present →
/// validateOrigin; Sec-Fetch present → block cross-site navigation,
/// else forced validate; Origin/Referer present → forced validate.
pub fn validate_form_csrf(
    config: &AuthConfig,
    registry_hosts: &HashSet<String>,
    headers: &OriginHeaders,
) -> Result<(), AuthError> {
    if headers.has_cookie {
        return validate_origin(config, registry_hosts, headers, false);
    }
    let has_fetch = [
        &headers.sec_fetch_site,
        &headers.sec_fetch_mode,
        &headers.sec_fetch_dest,
    ]
    .iter()
    .any(|v| v.as_deref().map(str::trim).is_some_and(|s| !s.is_empty()));
    if has_fetch {
        if headers.sec_fetch_site.as_deref() == Some("cross-site")
            && headers.sec_fetch_mode.as_deref() == Some("navigate")
        {
            return Err(AuthError::forbidden(
                "CROSS_SITE_NAVIGATION_LOGIN_BLOCKED",
                "Cross-site navigation login blocked. This request appears to be a CSRF attack.",
            ));
        }
        return validate_origin(config, registry_hosts, headers, true);
    }
    if headers.origin.is_some() || headers.referer.is_some() {
        return validate_origin(config, registry_hosts, headers, true);
    }
    Ok(())
}

/// Validate callback-style URLs from body/query (BA origin middleware
/// labels → error codes). Relative paths allowed when safe.
pub fn validate_callback_url(
    config: &AuthConfig,
    registry_hosts: &HashSet<String>,
    url: Option<&str>,
    label: &str,
) -> Result<(), AuthError> {
    let Some(url) = url.filter(|u| !u.is_empty()) else {
        return Ok(());
    };
    if is_trusted_url(config, registry_hosts, url, true) {
        return Ok(());
    }
    let (code, message) = match label {
        "callbackURL" => ("INVALID_CALLBACK_URL", "Invalid callbackURL"),
        "redirectURL" => ("INVALID_REDIRECT_URL", "Invalid redirectURL"),
        "errorCallbackURL" => ("INVALID_ERROR_CALLBACK_URL", "Invalid errorCallbackURL"),
        "newUserCallbackURL" => (
            "INVALID_NEW_USER_CALLBACK_URL",
            "Invalid newUserCallbackURL",
        ),
        _ => ("INVALID_ORIGIN", "Invalid origin"),
    };
    Err(AuthError::forbidden(code, message))
}
