//! Axum tenant-resolution middleware skeleton (Batch 1 lane C).
//! Mirrors Node TenantMiddleware + TenantGuard + subscription gate
//! decision mapping. Registry poller / quota IO / session guard land
//! in later lanes; snapshot swap here is the shared surface.

use std::collections::HashMap;
use std::net::SocketAddr;
use std::sync::{Arc, RwLock};

use axum::Json;
use axum::extract::{ConnectInfo, Request, State};
use axum::http::{HeaderMap, HeaderValue, StatusCode};
use axum::middleware::Next;
use axum::response::{IntoResponse, Response};
use ecomate_domain::tenancy::{
    GateDecision, HostResolution, TenantDomainConfig, TenantRecord, WebsiteRecord, is_private_ip,
    normalise_host, resolve_tenant_host,
};
use serde_json::json;

/// Exact host-row binding: host -> (tenant, website, role).
/// The row is authoritative — a website fallback subdomain row
/// wins over slug classification of the same host string.
#[derive(Debug, Clone)]
pub struct HostBinding {
    pub record: Arc<TenantRecord>,
    pub website_id: Option<String>,
    pub website_role: Option<String>,
    pub is_redirect: bool,
}

/// In-memory registry snapshot; replaced atomically on each poll
/// (Node: TenantRegistryService.replace). Lookup = hashmap, zero IO.
#[derive(Default)]
pub struct RegistrySnapshot {
    pub by_slug: HashMap<String, Arc<TenantRecord>>,
    pub by_host: HashMap<String, Arc<TenantRecord>>,
    pub by_host_binding: HashMap<String, HostBinding>,
    pub by_id: HashMap<String, Arc<TenantRecord>>,
    pub domain_config: Option<TenantDomainConfig>,
}

impl RegistrySnapshot {
    pub fn from_records(
        records: Vec<TenantRecord>,
        domain_config: Option<TenantDomainConfig>,
    ) -> Self {
        let mut snap = Self {
            domain_config,
            ..Default::default()
        };
        for mut record in records {
            record.slug = record.slug.trim().to_lowercase();
            record.hosts = record
                .hosts
                .iter()
                .map(|h| normalise_host(h))
                .filter(|h| !h.is_empty())
                .collect();
            record.redirect_hosts = record
                .redirect_hosts
                .iter()
                .map(|h| normalise_host(h))
                .filter(|h| !h.is_empty())
                .collect();
            // is_default must be real + singular before any
            // binding/default lookup (see TenantRecord::
            // normalize_websites): drift here served one
            // website's identity/cache on another's host.
            record.normalize_websites();
            for website in &mut record.websites {
                website.main_host = website
                    .main_host
                    .as_deref()
                    .map(normalise_host)
                    .filter(|h| !h.is_empty());
                for host in &mut website.hosts {
                    host.host = normalise_host(&host.host);
                }
                website.hosts.retain(|h| !h.host.is_empty());
            }
            let record = Arc::new(record);
            for host in &record.hosts {
                snap.by_host.insert(host.clone(), Arc::clone(&record));
                // Legacy host rows bind to the default website
                // when website identity is published; website
                // host rows below refine the binding per host.
                snap.by_host_binding.insert(
                    host.clone(),
                    HostBinding {
                        record: Arc::clone(&record),
                        website_id: record.default_website().map(|w| w.id.clone()),
                        website_role: None,
                        is_redirect: record.redirect_hosts.contains(host),
                    },
                );
            }
            for website in &record.websites {
                for host in &website.hosts {
                    snap.by_host
                        .entry(host.host.clone())
                        .or_insert_with(|| Arc::clone(&record));
                    snap.by_host_binding.insert(
                        host.host.clone(),
                        HostBinding {
                            record: Arc::clone(&record),
                            website_id: Some(website.id.clone()),
                            website_role: host.role.clone(),
                            is_redirect: host.is_redirect
                                || record.redirect_hosts.contains(&host.host),
                        },
                    );
                }
            }
            snap.by_id.insert(record.id.clone(), Arc::clone(&record));
            snap.by_slug.insert(record.slug.clone(), record);
        }
        snap
    }
}

/// Outcome of one completed registry sync (Node
/// TenantRegistrySyncService.refreshNow + getStatus, reduced to
/// what this process tracks).
#[derive(Debug, Clone)]
pub struct RegistrySyncStatus {
    pub tenants: usize,
    /// Entitlement fingerprint differed from the previous sync.
    pub changed: bool,
    pub last_refresh_at_ms: i64,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum RegistryRefreshError {
    /// Poller never started (PLATFORM_API_URL /
    /// INTERNAL_SERVICE_SECRET missing): nothing can re-fetch.
    NotConfigured,
    /// Platform fetch failed; last-known-good snapshot kept.
    Failed(String),
    /// Poll did not complete in time (it may still land; the
    /// snapshot swap is not cancelled).
    Timeout,
}

#[derive(Default)]
struct SyncState {
    poller_alive: bool,
    /// Seq of the most recently begun poll.
    begun_seq: u64,
    /// Seq + outcome of the most recently completed poll.
    completed_seq: u64,
    changed: bool,
    last_refresh_at_ms: i64,
    last_error: Option<String>,
}

#[derive(Clone, Default)]
pub struct TenantRegistry {
    inner: Arc<RwLock<Arc<RegistrySnapshot>>>,
    refresh: Arc<tokio::sync::Notify>,
    sync: Arc<RwLock<SyncState>>,
    done: Arc<tokio::sync::Notify>,
}

impl TenantRegistry {
    pub fn replace(&self, snapshot: RegistrySnapshot) {
        if let Ok(mut guard) = self.inner.write() {
            *guard = Arc::new(snapshot);
        }
    }

    /// Ask the poller (tenant-api bin) to refresh now instead of
    /// waiting for the next interval (Node refreshNow()).
    /// Fire-and-forget; entitlements refresh uses refresh_now.
    pub fn request_refresh(&self) {
        self.refresh.notify_one();
    }

    /// Poller side: resolves when a refresh is requested.
    pub async fn refresh_requested(&self) {
        self.refresh.notified().await;
    }

    /// Poller side: mark the sync loop running (refresh_now
    /// answers NotConfigured until then).
    pub fn mark_poller_alive(&self) {
        if let Ok(mut s) = self.sync.write() {
            s.poller_alive = true;
        }
    }

    /// Poller side: a platform fetch is starting. Returns its seq.
    pub fn begin_refresh(&self) -> u64 {
        match self.sync.write() {
            Ok(mut s) => {
                s.begun_seq += 1;
                s.begun_seq
            }
            Err(_) => 0,
        }
    }

    /// Poller side: fetch finished (snapshot already swapped on
    /// success, last-known-good kept on error). Wakes refresh_now
    /// waiters for this seq.
    pub fn complete_refresh(&self, seq: u64, changed: bool, error: Option<String>) {
        if let Ok(mut s) = self.sync.write() {
            s.completed_seq = seq;
            s.changed = changed;
            s.last_error = error;
            s.last_refresh_at_ms = std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| i64::try_from(d.as_millis()).unwrap_or(i64::MAX))
                .unwrap_or(0);
        }
        self.done.notify_waiters();
    }

    /// Immediate refresh (Node refreshNow, awaited): wake the
    /// poller and wait until a poll that BEGAN after this request
    /// completes — a stale in-flight poll that fetched pre-toggle
    /// data can never ack this request; the stored Notify permit
    /// makes the poller re-fetch right after it. On success the
    /// snapshot the middleware/guard read is already swapped.
    pub async fn refresh_now(
        &self,
        timeout: std::time::Duration,
    ) -> Result<RegistrySyncStatus, RegistryRefreshError> {
        let begun_at_request = {
            let s = self
                .sync
                .read()
                .map_err(|_| RegistryRefreshError::Failed("registry sync state poisoned".into()))?;
            if !s.poller_alive {
                return Err(RegistryRefreshError::NotConfigured);
            }
            s.begun_seq
        };
        self.refresh.notify_one();
        let deadline = tokio::time::Instant::now() + timeout;
        loop {
            // Register before checking so a completion between
            // check and await cannot be missed.
            let notified = self.done.notified();
            tokio::pin!(notified);
            let _ = notified.as_mut().enable();
            {
                let s = self.sync.read().map_err(|_| {
                    RegistryRefreshError::Failed("registry sync state poisoned".into())
                })?;
                if s.completed_seq > begun_at_request {
                    if let Some(e) = &s.last_error {
                        return Err(RegistryRefreshError::Failed(e.clone()));
                    }
                    return Ok(RegistrySyncStatus {
                        tenants: self.tenant_count(),
                        changed: s.changed,
                        last_refresh_at_ms: s.last_refresh_at_ms,
                    });
                }
            }
            if tokio::time::timeout_at(deadline, notified).await.is_err() {
                return Err(RegistryRefreshError::Timeout);
            }
        }
    }

    pub fn tenant_count(&self) -> usize {
        self.snapshot().by_id.len()
    }

    pub fn snapshot(&self) -> Arc<RegistrySnapshot> {
        self.inner
            .read()
            .map(|g| Arc::clone(&g))
            .unwrap_or_else(|_| Arc::new(RegistrySnapshot::default()))
    }
}

/// Request-scoped tenant context (Node TenantContext / ALS equivalent:
/// axum extension, never a global).
#[derive(Debug, Clone)]
pub struct TenantContext {
    pub tenant_id: String,
    pub slug: String,
    pub status: String,
    pub base_domain: Option<String>,
    pub canonical_host: Option<String>,
    pub is_alias: bool,
    pub is_system: bool,
    pub record: Arc<TenantRecord>,
    /// Resolved EcoMate Website (Phase 2). None only for the
    /// legacy registry shape / dev default tenant, where the
    /// tenant is its one implicit website.
    pub website_id: Option<String>,
    pub website_slug: Option<String>,
    /// Display name (Phase 7 snapshot source; never the slug).
    pub website_name: Option<String>,
    pub website_status: Option<String>,
    pub website_role: Option<String>,
    pub website_canonical_host: Option<String>,
    pub template_id: Option<String>,
    pub template_version: Option<String>,
    pub is_default_website: bool,
}

/// Resolved website identity fields copied into TenantContext.
struct WebsiteFields {
    website_id: Option<String>,
    website_slug: Option<String>,
    website_name: Option<String>,
    website_status: Option<String>,
    website_role: Option<String>,
    website_canonical_host: Option<String>,
    template_id: Option<String>,
    template_version: Option<String>,
    is_default_website: bool,
}

impl TenantContext {
    fn website_fields(website: Option<&WebsiteRecord>, role: Option<String>) -> WebsiteFields {
        match website {
            Some(w) => WebsiteFields {
                website_id: Some(w.id.clone()),
                website_slug: Some(w.slug.clone()),
                website_name: w.name.clone().filter(|n| !n.trim().is_empty()),
                website_status: Some(w.status.clone()),
                website_role: role,
                website_canonical_host: w.main_host.clone(),
                template_id: Some(w.template_id.clone()),
                template_version: w.template_version.clone(),
                is_default_website: w.is_default,
            },
            // No website record = no default website. Never
            // fake `true`: identity overlay keys tenant
            // branding off this flag, and a fake default let a
            // non-default website inherit it (and vice versa).
            None => WebsiteFields {
                website_id: None,
                website_slug: None,
                website_name: None,
                website_status: None,
                website_role: role,
                website_canonical_host: None,
                template_id: None,
                template_version: None,
                is_default_website: false,
            },
        }
    }
}

fn header_str<'a>(headers: &'a HeaderMap, name: &str) -> Option<&'a str> {
    headers.get(name).and_then(|v| v.to_str().ok())
}

/// Timing-safe equality for the internal secret (length leak matches Node).
fn secret_matches(provided: &str, expected: &str) -> bool {
    let (a, b) = (provided.as_bytes(), expected.as_bytes());
    if a.len() != b.len() {
        return false;
    }
    let mut diff = 0u8;
    for (x, y) in a.iter().zip(b.iter()) {
        diff |= x ^ y;
    }
    diff == 0
}

/// Node isInternalRequest: secret header AND private TCP peer.
pub fn is_internal_request(
    headers: &HeaderMap,
    peer: Option<SocketAddr>,
    internal_secret: Option<&str>,
) -> bool {
    let Some(secret) = internal_secret.filter(|s| !s.is_empty()) else {
        return false;
    };
    let Some(provided) = header_str(headers, "x-internal-secret") else {
        return false;
    };
    if !secret_matches(provided, secret) {
        return false;
    }
    peer.map(|addr| is_private_ip(&addr.ip().to_string()))
        .unwrap_or(false)
}

#[derive(Clone)]
pub struct TenantMiddlewareState {
    pub registry: TenantRegistry,
    pub env_domain_config: TenantDomainConfig,
    pub internal_secret: Option<String>,
    /// DEFAULT_TENANT_ID bridge, non-production only (Node parity).
    pub default_tenant: Option<(String, String)>,
}

/// Resolve host -> TenantContext extension. Unknown/platform host passes
/// through with NO context (TenantGuard decides per route), exactly as Node.
pub async fn tenant_middleware(
    State(state): State<TenantMiddlewareState>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    mut request: Request,
    next: Next,
) -> Response {
    let internal = is_internal_request(
        request.headers(),
        Some(peer),
        state.internal_secret.as_deref(),
    );
    let host_header = if internal {
        header_str(request.headers(), "x-tenant-host")
            .or_else(|| header_str(request.headers(), "host"))
    } else {
        header_str(request.headers(), "host")
    }
    .map(str::to_string);

    let mut noindex = false;
    if let Some(host) = host_header.as_deref() {
        let snapshot = state.registry.snapshot();
        let config = snapshot
            .domain_config
            .clone()
            .unwrap_or_else(|| state.env_domain_config.clone());
        let normalised = normalise_host(host);
        let resolution = resolve_tenant_host(host, &config);
        // Exact registry host row first (Phase 2): a website
        // primary/alias/fallback row is authoritative for its
        // host, including a fallback subdomain whose label is
        // not the tenant slug. Platform hosts never bind.
        let binding = match &resolution {
            HostResolution::Platform { .. } => None,
            _ => snapshot.by_host_binding.get(&normalised),
        };
        if let Some(binding) = binding {
            let record = &binding.record;
            let website = binding
                .website_id
                .as_deref()
                .and_then(|id| record.website(id))
                .or_else(|| record.default_website());
            let website_main = website
                .and_then(|w| w.main_host.clone())
                .or_else(|| record.main_host.clone());
            // Alias determination: explicit redirect row, an
            // ALIAS website role, or a non-primary base-domain
            // slug host. A default website's subdomain fallback
            // keeps serving (legacy single-website behaviour);
            // a non-default website's fallback canonicalises to
            // that website's own main host.
            let base_alias = match &resolution {
                HostResolution::Tenant { is_alias, .. } => *is_alias,
                _ => false,
            };
            let role_alias = binding.website_role.as_deref() == Some("ALIAS");
            let fallback_of_non_default = binding.website_role.as_deref()
                == Some("SUBDOMAIN_FALLBACK")
                && website.is_some_and(|w| !w.is_default)
                && website_main.as_deref() != Some(normalised.as_str());
            let is_alias =
                binding.is_redirect || role_alias || base_alias || fallback_of_non_default;
            let canonical_host = if is_alias {
                match &resolution {
                    // Base-domain alias of the default website:
                    // canonical is the primary-base slug host
                    // (unchanged legacy behaviour), unless this
                    // host row belongs to another website.
                    HostResolution::Tenant { canonical_host, .. }
                        if website.is_none_or(|w| w.is_default)
                            && !binding.is_redirect
                            && !role_alias =>
                    {
                        canonical_host.clone()
                    }
                    _ => website_main.clone().unwrap_or_else(|| normalised.clone()),
                }
            } else {
                normalised.clone()
            };
            noindex = is_alias;
            let WebsiteFields {
                website_id,
                website_slug,
                website_name,
                website_status,
                website_role,
                website_canonical_host,
                template_id,
                template_version,
                is_default_website,
            } = TenantContext::website_fields(website, binding.website_role.clone());
            request.extensions_mut().insert(TenantContext {
                tenant_id: record.id.clone(),
                slug: record.slug.clone(),
                status: record.status.clone(),
                base_domain: match &resolution {
                    HostResolution::Tenant { base_domain, .. } => Some(base_domain.clone()),
                    _ => None,
                },
                canonical_host: Some(canonical_host),
                is_alias,
                is_system: record.is_system,
                record: Arc::clone(record),
                website_id,
                website_slug,
                website_name,
                website_status,
                website_role,
                website_canonical_host: website_canonical_host.or(website_main),
                template_id,
                template_version,
                is_default_website,
            });
        } else if let HostResolution::Tenant {
            slug,
            base_domain,
            canonical_host,
            is_alias,
        } = resolution
        {
            // Slug host with no exact row (subdomain row not yet
            // published): the tenant's default website.
            if let Some(record) = snapshot.by_slug.get(&slug) {
                noindex = is_alias;
                let website = record.default_website();
                let WebsiteFields {
                    website_id,
                    website_slug,
                    website_name,
                    website_status,
                    website_role,
                    website_canonical_host,
                    template_id,
                    template_version,
                    is_default_website,
                } = TenantContext::website_fields(website, None);
                request.extensions_mut().insert(TenantContext {
                    tenant_id: record.id.clone(),
                    slug: record.slug.clone(),
                    status: record.status.clone(),
                    base_domain: Some(base_domain),
                    canonical_host: Some(canonical_host),
                    is_alias,
                    is_system: record.is_system,
                    record: Arc::clone(record),
                    website_id,
                    website_slug,
                    website_name,
                    website_status,
                    website_role,
                    website_canonical_host,
                    template_id,
                    template_version,
                    is_default_website,
                });
            }
        }
    }

    if request.extensions().get::<TenantContext>().is_none()
        && let Some((id, slug)) = &state.default_tenant
    {
        let record = Arc::new(TenantRecord {
            id: id.clone(),
            slug: slug.clone(),
            status: "active".to_string(),
            ..Default::default()
        });
        request.extensions_mut().insert(TenantContext {
            tenant_id: id.clone(),
            slug: slug.clone(),
            status: "active".to_string(),
            base_domain: None,
            canonical_host: None,
            is_alias: false,
            is_system: false,
            record,
            website_id: None,
            website_slug: None,
            website_name: None,
            website_status: None,
            website_role: None,
            website_canonical_host: None,
            template_id: None,
            template_version: None,
            is_default_website: false,
        });
    }

    // Handlers split: most extract Extension<TenantContext>, orders/
    // inbox/realtime extract Extension<Arc<TenantContext>>. Insert
    // both or those modules never see a tenant (wave-15 PG proof).
    if let Some(c) = request.extensions().get::<TenantContext>().cloned() {
        request.extensions_mut().insert(Arc::new(c));
    }

    // Phase 8 gap: rate limit by resolved tenant + EcoMate
    // Website (dark unless WEBSITE_RATE_LIMIT_ENABLED=true).
    // Internal (SSR/storefront-rewrite) traffic and requests
    // with no tenant context are exempt; one website's abuse
    // must not starve the tenant's other websites.
    if !internal
        && let Some(ctx) = request.extensions().get::<TenantContext>()
        && !ctx.is_system
        && !request.uri().path().starts_with("/health")
    {
        let client_ip = header_str(request.headers(), "x-forwarded-for")
            .and_then(|v| v.split(',').next())
            .map(str::trim)
            .filter(|v| !v.is_empty())
            .map(str::to_string)
            .unwrap_or_else(|| peer.ip().to_string());
        if let Err(retry_secs) = website_rate_limit_check(
            &ctx.tenant_id,
            ctx.website_id.as_deref().unwrap_or("default"),
            &client_ip,
        ) {
            let mut response = (
                StatusCode::TOO_MANY_REQUESTS,
                Json(json!({
                    "statusCode": 429,
                    "code": "RATE_LIMITED",
                    "message": "Too many requests",
                })),
            )
                .into_response();
            if let Ok(v) = HeaderValue::from_str(&retry_secs.to_string()) {
                response.headers_mut().insert("retry-after", v);
            }
            return response;
        }
    }

    let mut response = next.run(request).await;
    if noindex {
        response
            .headers_mut()
            .insert("x-robots-tag", HeaderValue::from_static("noindex"));
    }
    response
}

/// Phase 8 gap — per-tenant+EcoMate-Website rate limiting.
///
/// Dark by default: nothing is limited unless
/// `WEBSITE_RATE_LIMIT_ENABLED=true` (exact value, same
/// convention as WEBSITE_COMMERCE_ENABLED), so enabling is a
/// staging-first operator decision with env-tunable ceilings:
/// - per (tenant, website, client IP): `WEBSITE_RATE_LIMIT_IP_RPS`
///   (default 30) + `WEBSITE_RATE_LIMIT_IP_BURST` (default 60);
/// - aggregate per (tenant, website): `WEBSITE_RATE_LIMIT_RPS`
///   (default 600) + `WEBSITE_RATE_LIMIT_BURST` (default 1200),
///   so rotating/spoofing client IPs cannot evade the ceiling.
///
/// A value of 0 disables that bucket. In-memory per replica
/// (tenant-api replicas multiply the effective ceiling — tune
/// env when scaling out, same caveat as the Phase 8 cert bucket).
#[derive(Debug, Clone, Copy, PartialEq)]
struct RateLimitConfig {
    enabled: bool,
    ip_rps: f64,
    ip_burst: f64,
    agg_rps: f64,
    agg_burst: f64,
}

fn rate_limit_config(get: impl Fn(&str) -> Option<String>) -> RateLimitConfig {
    fn num(get: &impl Fn(&str) -> Option<String>, key: &str, default: f64) -> f64 {
        match get(key).and_then(|v| v.trim().parse::<f64>().ok()) {
            Some(0.0) => 0.0,
            Some(v) if v > 0.0 => v.clamp(1.0, 100_000.0),
            _ => default,
        }
    }
    RateLimitConfig {
        enabled: get("WEBSITE_RATE_LIMIT_ENABLED").as_deref() == Some("true"),
        ip_rps: num(&get, "WEBSITE_RATE_LIMIT_IP_RPS", 30.0),
        ip_burst: num(&get, "WEBSITE_RATE_LIMIT_IP_BURST", 60.0),
        agg_rps: num(&get, "WEBSITE_RATE_LIMIT_RPS", 600.0),
        agg_burst: num(&get, "WEBSITE_RATE_LIMIT_BURST", 1200.0),
    }
}

#[derive(Debug, Clone, Copy)]
struct TokenBucket {
    tokens: f64,
    last_ms: u64,
}

/// Token-bucket store; pure (clock injected) for tests.
#[derive(Default)]
struct WebsiteRateLimiter {
    buckets: HashMap<String, TokenBucket>,
}

const RATE_LIMIT_MAX_BUCKETS: usize = 100_000;

impl WebsiteRateLimiter {
    /// Ok = allowed (one token taken from each enabled bucket);
    /// Err(secs) = retry after. A denied request takes no token
    /// from either bucket, so a hot IP cannot drain the
    /// aggregate bucket for everyone else.
    fn check(
        &mut self,
        cfg: &RateLimitConfig,
        tenant: &str,
        website: &str,
        client_ip: &str,
        now_ms: u64,
    ) -> Result<(), u64> {
        if !cfg.enabled {
            return Ok(());
        }
        let keys = [
            (
                format!("{tenant}|{website}|{client_ip}"),
                cfg.ip_rps,
                cfg.ip_burst,
            ),
            (format!("{tenant}|{website}"), cfg.agg_rps, cfg.agg_burst),
        ];
        // Refill + peek first; only consume when both allow.
        let mut retry: Option<u64> = None;
        for (key, rps, burst) in &keys {
            if *rps <= 0.0 || *burst <= 0.0 {
                continue;
            }
            let bucket = self.bucket(key, *burst, now_ms);
            let refilled = refilled_tokens(bucket, *rps, *burst, now_ms);
            if refilled < 1.0 {
                let wait = ((1.0 - refilled) / rps).ceil() as u64;
                retry = Some(retry.map_or(wait.max(1), |r: u64| r.max(wait.max(1))));
            }
        }
        if let Some(secs) = retry {
            return Err(secs);
        }
        for (key, rps, burst) in &keys {
            if *rps <= 0.0 || *burst <= 0.0 {
                continue;
            }
            if let Some(bucket) = self.buckets.get_mut(key) {
                bucket.tokens = refilled_tokens(bucket, *rps, *burst, now_ms) - 1.0;
                bucket.last_ms = now_ms;
            }
        }
        Ok(())
    }

    fn bucket(&mut self, key: &str, burst: f64, now_ms: u64) -> &TokenBucket {
        if !self.buckets.contains_key(key) && self.buckets.len() >= RATE_LIMIT_MAX_BUCKETS {
            // Shed idle buckets; if still full, the new key gets
            // a transient full bucket below via entry on a
            // cleared slot — never grow unbounded under IP churn.
            self.buckets
                .retain(|_, b| now_ms.saturating_sub(b.last_ms) < 60_000);
            if self.buckets.len() >= RATE_LIMIT_MAX_BUCKETS {
                self.buckets.clear();
            }
        }
        self.buckets.entry(key.to_string()).or_insert(TokenBucket {
            tokens: burst,
            last_ms: now_ms,
        })
    }
}

fn refilled_tokens(bucket: &TokenBucket, rps: f64, burst: f64, now_ms: u64) -> f64 {
    let elapsed = now_ms.saturating_sub(bucket.last_ms) as f64 / 1000.0;
    (bucket.tokens + elapsed * rps).min(burst)
}

fn website_rate_limit_check(tenant: &str, website: &str, client_ip: &str) -> Result<(), u64> {
    use std::sync::OnceLock;
    static CFG: OnceLock<RateLimitConfig> = OnceLock::new();
    let cfg = CFG.get_or_init(|| rate_limit_config(|k| std::env::var(k).ok()));
    if !cfg.enabled {
        return Ok(());
    }
    static LIMITER: std::sync::Mutex<Option<WebsiteRateLimiter>> = std::sync::Mutex::new(None);
    let now_ms = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0);
    let mut guard = match LIMITER.lock() {
        Ok(g) => g,
        // Poisoned lock: fail open rather than 429 everyone.
        Err(_) => return Ok(()),
    };
    guard
        .get_or_insert_with(WebsiteRateLimiter::default)
        .check(cfg, tenant, website, client_ip, now_ms)
}

/// Node forbidden() contract: 403 {statusCode, code, message}.
pub fn forbidden_response(code: &str, message: &str) -> Response {
    (
        StatusCode::FORBIDDEN,
        Json(json!({"statusCode": 403, "code": code, "message": message})),
    )
        .into_response()
}

/// TenantGuard equivalent for routes without @SkipTenant.
pub fn require_tenant_context(request: &Request) -> Result<&TenantContext, Response> {
    request
        .extensions()
        .get::<TenantContext>()
        .ok_or_else(|| forbidden_response("TENANT_CONTEXT_REQUIRED", "Tenant context is required"))
}

/// Map a pure gate decision to the HTTP contract (None = allow).
pub fn gate_response(decision: GateDecision) -> Option<Response> {
    match decision {
        GateDecision::Allow => None,
        GateDecision::Deny { code, message } => Some(forbidden_response(code, &message)),
    }
}

#[cfg(test)]
#[allow(clippy::panic, clippy::expect_used, clippy::unwrap_used)]
mod tests {
    use super::*;
    use axum::Router;
    use axum::body::Body;
    use axum::http::Request as HttpRequest;
    use axum::routing::get;
    use tower::ServiceExt;

    #[test]
    fn rate_limit_dark_by_default_and_config_parses() {
        let cfg = rate_limit_config(|_| None);
        assert!(!cfg.enabled);
        assert_eq!((cfg.ip_rps, cfg.ip_burst), (30.0, 60.0));
        assert_eq!((cfg.agg_rps, cfg.agg_burst), (600.0, 1200.0));
        let cfg = rate_limit_config(|k| match k {
            "WEBSITE_RATE_LIMIT_ENABLED" => Some("true".into()),
            "WEBSITE_RATE_LIMIT_IP_RPS" => Some("0".into()),
            "WEBSITE_RATE_LIMIT_RPS" => Some("junk".into()),
            _ => None,
        });
        assert!(cfg.enabled);
        assert_eq!(cfg.ip_rps, 0.0);
        assert_eq!(cfg.agg_rps, 600.0);
        // Dark: unlimited.
        let mut limiter = WebsiteRateLimiter::default();
        let dark = rate_limit_config(|_| None);
        for _ in 0..10_000 {
            assert!(limiter.check(&dark, "t", "w", "1.2.3.4", 0).is_ok());
        }
    }

    #[test]
    fn rate_limit_is_per_website_and_per_ip_with_aggregate() {
        let cfg = RateLimitConfig {
            enabled: true,
            ip_rps: 1.0,
            ip_burst: 2.0,
            agg_rps: 1.0,
            agg_burst: 3.0,
        };
        let mut limiter = WebsiteRateLimiter::default();
        // IP bucket: burst 2 on website A.
        assert!(limiter.check(&cfg, "t", "a", "1.1.1.1", 0).is_ok());
        assert!(limiter.check(&cfg, "t", "a", "1.1.1.1", 0).is_ok());
        assert_eq!(limiter.check(&cfg, "t", "a", "1.1.1.1", 0), Err(1));
        // Same IP, other website: unaffected (isolation).
        assert!(limiter.check(&cfg, "t", "b", "1.1.1.1", 0).is_ok());
        // Other IP on A: aggregate (3) still has 1 left.
        assert!(limiter.check(&cfg, "t", "a", "2.2.2.2", 0).is_ok());
        // Aggregate now empty: a fresh IP is capped too.
        assert!(limiter.check(&cfg, "t", "a", "3.3.3.3", 0).is_err());
        // Refill after 1s at 1 rps.
        assert!(limiter.check(&cfg, "t", "a", "3.3.3.3", 1000).is_ok());
        // Denied requests did not drain: website B still fine.
        assert!(limiter.check(&cfg, "t", "b", "9.9.9.9", 1000).is_ok());
    }

    fn two_website_state() -> TenantMiddlewareState {
        use ecomate_domain::tenancy::{WebsiteHost, WebsiteRecord};
        let registry = TenantRegistry::default();
        registry.replace(RegistrySnapshot::from_records(
            vec![TenantRecord {
                id: "t-zammam".into(),
                slug: "zammam".into(),
                status: "ACTIVE".into(),
                hosts: vec![
                    "a.example.com".into(),
                    "b.example.com".into(),
                    "zammam.faah.net".into(),
                ],
                main_host: Some("a.example.com".into()),
                websites: vec![
                    WebsiteRecord {
                        id: "w-a".into(),
                        slug: "zammam".into(),
                        status: "ACTIVE".into(),
                        is_default: true,
                        template_id: "classic".into(),
                        main_host: Some("a.example.com".into()),
                        hosts: vec![
                            WebsiteHost {
                                host: "a.example.com".into(),
                                role: Some("PRIMARY".into()),
                                is_redirect: false,
                            },
                            WebsiteHost {
                                host: "zammam.faah.net".into(),
                                role: Some("SUBDOMAIN_FALLBACK".into()),
                                is_redirect: false,
                            },
                        ],
                        ..Default::default()
                    },
                    WebsiteRecord {
                        id: "w-b".into(),
                        slug: "zammam-b".into(),
                        status: "DISABLED".into(),
                        template_id: "essential".into(),
                        template_version: Some("2".into()),
                        main_host: Some("b.example.com".into()),
                        hosts: vec![WebsiteHost {
                            host: "b.example.com".into(),
                            role: Some("PRIMARY".into()),
                            is_redirect: false,
                        }],
                        ..Default::default()
                    },
                ],
                ..Default::default()
            }],
            None,
        ));
        let mut config = TenantDomainConfig::from_primary("faah.net");
        config.base_domains = vec!["faah.net".into()];
        TenantMiddlewareState {
            registry,
            env_domain_config: config,
            internal_secret: Some("test-secret".into()),
            default_tenant: None,
        }
    }

    fn state() -> TenantMiddlewareState {
        let registry = TenantRegistry::default();
        registry.replace(RegistrySnapshot::from_records(
            vec![TenantRecord {
                id: "t-zammam".into(),
                slug: "zammam".into(),
                status: "ACTIVE".into(),
                hosts: vec!["zammam.example.com".into(), "www.zammam.example.com".into()],
                main_host: Some("zammam.example.com".into()),
                redirect_hosts: vec!["www.zammam.example.com".into()],
                ..Default::default()
            }],
            None,
        ));
        let mut config = TenantDomainConfig::from_primary("faah.net");
        config.base_domains = vec!["faah.net".into(), "staging.faah.net".into()];
        TenantMiddlewareState {
            registry,
            env_domain_config: config,
            internal_secret: Some("test-secret".into()),
            default_tenant: None,
        }
    }

    async fn probe_with(
        state: TenantMiddlewareState,
        headers: &[(&str, &str)],
        peer: &str,
    ) -> (StatusCode, HeaderMap, String) {
        let app = Router::new()
            .route(
                "/api/products",
                get(|req: Request| async move {
                    match req.extensions().get::<TenantContext>() {
                        Some(ctx) => format!(
                            "tenant:{} website:{} status:{} canonical:{}",
                            ctx.tenant_id,
                            ctx.website_id.as_deref().unwrap_or("-"),
                            ctx.website_status.as_deref().unwrap_or("-"),
                            ctx.canonical_host.as_deref().unwrap_or("-")
                        ),
                        None => "none".to_string(),
                    }
                }),
            )
            .layer(axum::middleware::from_fn_with_state(
                state,
                tenant_middleware,
            ));
        let mut builder = HttpRequest::builder().uri("/api/products");
        for (k, v) in headers {
            builder = builder.header(*k, *v);
        }
        let mut req = builder.body(Body::empty()).expect("request");
        req.extensions_mut()
            .insert(ConnectInfo(peer.parse::<SocketAddr>().expect("peer")));
        let res = app.oneshot(req).await.expect("response");
        let status = res.status();
        let headers = res.headers().clone();
        let body = axum::body::to_bytes(res.into_body(), 4096)
            .await
            .expect("body");
        (status, headers, String::from_utf8_lossy(&body).to_string())
    }

    async fn probe(headers: &[(&str, &str)], peer: &str) -> (StatusCode, HeaderMap, String) {
        let app = Router::new()
            .route(
                "/api/products",
                get(|req: Request| async move {
                    match req.extensions().get::<TenantContext>() {
                        Some(ctx) => format!("tenant:{}", ctx.tenant_id),
                        None => "none".to_string(),
                    }
                }),
            )
            .layer(axum::middleware::from_fn_with_state(
                state(),
                tenant_middleware,
            ));
        let mut builder = HttpRequest::builder().uri("/api/products");
        for (k, v) in headers {
            builder = builder.header(*k, *v);
        }
        let mut req = builder.body(Body::empty()).expect("request");
        req.extensions_mut()
            .insert(ConnectInfo(peer.parse::<SocketAddr>().expect("peer")));
        let res = app.oneshot(req).await.expect("response");
        let status = res.status();
        let headers = res.headers().clone();
        let body = axum::body::to_bytes(res.into_body(), 4096)
            .await
            .expect("body");
        (status, headers, String::from_utf8_lossy(&body).to_string())
    }

    #[tokio::test]
    async fn two_websites_resolve_to_their_own_identity() {
        // Website B primary host -> website B (disabled status
        // carried, canonical is B's own host, never A's).
        let (_, _, body) = probe_with(
            two_website_state(),
            &[("host", "b.example.com")],
            "203.0.113.9:1234",
        )
        .await;
        assert_eq!(
            body,
            "tenant:t-zammam website:w-b status:DISABLED canonical:b.example.com"
        );
        // Default website fallback subdomain serves as website A.
        let (_, _, body) = probe_with(
            two_website_state(),
            &[("host", "zammam.faah.net")],
            "203.0.113.9:1234",
        )
        .await;
        assert_eq!(
            body,
            "tenant:t-zammam website:w-a status:ACTIVE canonical:zammam.faah.net"
        );
    }

    #[tokio::test]
    async fn slug_host_resolves() {
        let (_, headers, body) = probe(&[("host", "zammam.faah.net")], "203.0.113.9:1234").await;
        assert_eq!(body, "tenant:t-zammam");
        assert!(headers.get("x-robots-tag").is_none());
    }

    #[tokio::test]
    async fn alias_host_noindex() {
        let (_, headers, body) =
            probe(&[("host", "zammam.staging.faah.net")], "203.0.113.9:1234").await;
        assert_eq!(body, "tenant:t-zammam");
        assert_eq!(headers.get("x-robots-tag").expect("noindex"), "noindex");
    }

    #[tokio::test]
    async fn custom_redirect_host_noindex() {
        let (_, headers, body) =
            probe(&[("host", "www.zammam.example.com")], "203.0.113.9:1234").await;
        assert_eq!(body, "tenant:t-zammam");
        assert_eq!(headers.get("x-robots-tag").expect("noindex"), "noindex");
    }

    #[tokio::test]
    async fn unknown_host_no_context() {
        let (_, _, body) = probe(&[("host", "nope.faah.net")], "203.0.113.9:1234").await;
        assert_eq!(body, "none");
    }

    #[tokio::test]
    async fn x_tenant_host_only_internal() {
        // Public peer cannot pick a tenant with the override header.
        let (_, _, body) = probe(
            &[
                ("host", "api.faah.net"),
                ("x-tenant-host", "zammam.faah.net"),
                ("x-internal-secret", "test-secret"),
            ],
            "203.0.113.9:1234",
        )
        .await;
        assert_eq!(body, "none");
        // Private peer + secret can (SSR server-to-server).
        let (_, _, body) = probe(
            &[
                ("host", "api.faah.net"),
                ("x-tenant-host", "zammam.faah.net"),
                ("x-internal-secret", "test-secret"),
            ],
            "172.20.0.5:1234",
        )
        .await;
        assert_eq!(body, "tenant:t-zammam");
    }

    #[tokio::test]
    async fn x_tenant_host_wrong_or_missing_secret_never_overrides() {
        // Private peer alone is not enough: wrong secret and missing
        // secret both fall back to the real Host (no tenant here).
        for headers in [
            vec![
                ("host", "api.faah.net"),
                ("x-tenant-host", "zammam.faah.net"),
                ("x-internal-secret", "wrong-secret"),
            ],
            vec![
                ("host", "api.faah.net"),
                ("x-tenant-host", "zammam.faah.net"),
            ],
        ] {
            let (_, _, body) = probe(&headers, "172.20.0.5:1234").await;
            assert_eq!(body, "none");
        }
        // Override cannot move a request off its real tenant host
        // without the secret either.
        let (_, _, body) = probe(
            &[
                ("host", "zammam.faah.net"),
                ("x-tenant-host", "nope.faah.net"),
            ],
            "203.0.113.9:1234",
        )
        .await;
        assert_eq!(body, "tenant:t-zammam");
    }

    #[tokio::test]
    async fn refresh_request_wakes_poller() {
        let registry = TenantRegistry::default();
        assert_eq!(registry.tenant_count(), 0);
        registry.request_refresh();
        // Notify stores one permit: poller resolves immediately.
        tokio::time::timeout(
            std::time::Duration::from_millis(100),
            registry.refresh_requested(),
        )
        .await
        .expect("refresh wakeup");
    }

    fn record(features: &[&str]) -> TenantRecord {
        TenantRecord {
            id: "t-1".into(),
            slug: "zammam".into(),
            status: "ACTIVE".into(),
            features: Some(features.iter().map(|f| f.to_string()).collect()),
            ..Default::default()
        }
    }

    #[tokio::test]
    async fn refresh_now_not_configured_without_poller() {
        let registry = TenantRegistry::default();
        let err = registry
            .refresh_now(std::time::Duration::from_millis(50))
            .await
            .expect_err("no poller");
        assert_eq!(err, RegistryRefreshError::NotConfigured);
    }

    #[tokio::test]
    async fn refresh_now_awaits_swap_and_reports_status() {
        let registry = TenantRegistry::default();
        registry.replace(RegistrySnapshot::from_records(
            vec![record(&["storefront", "pos"])],
            None,
        ));
        registry.mark_poller_alive();
        // Fake poller: on wake, swap in toggled-off features.
        let poller = registry.clone();
        tokio::spawn(async move {
            poller.refresh_requested().await;
            let seq = poller.begin_refresh();
            poller.replace(RegistrySnapshot::from_records(
                vec![record(&["storefront"])],
                None,
            ));
            poller.complete_refresh(seq, true, None);
        });
        let status = registry
            .refresh_now(std::time::Duration::from_secs(2))
            .await
            .expect("refresh");
        assert_eq!(status.tenants, 1);
        assert!(status.changed);
        assert!(status.last_refresh_at_ms > 0);
        // Toggle visible immediately in the snapshot guard reads.
        let snap = registry.snapshot();
        assert_eq!(
            snap.by_slug["zammam"].features.as_deref(),
            Some(&["storefront".to_string()][..])
        );
    }

    #[tokio::test]
    async fn refresh_now_never_acked_by_stale_in_flight_poll() {
        let registry = TenantRegistry::default();
        registry.mark_poller_alive();
        // Poll begun BEFORE the request (fetched pre-toggle data).
        let stale_seq = registry.begin_refresh();
        let waiter = {
            let registry = registry.clone();
            tokio::spawn(async move {
                registry
                    .refresh_now(std::time::Duration::from_secs(2))
                    .await
            })
        };
        // Let refresh_now capture begun_seq + store its permit.
        tokio::time::sleep(std::time::Duration::from_millis(20)).await;
        registry.replace(RegistrySnapshot::from_records(
            vec![record(&["storefront", "pos"])],
            None,
        ));
        registry.complete_refresh(stale_seq, true, None);
        // Stored permit wakes the poller for a fresh fetch.
        tokio::time::timeout(
            std::time::Duration::from_millis(500),
            registry.refresh_requested(),
        )
        .await
        .expect("re-poll wakeup");
        let seq = registry.begin_refresh();
        registry.replace(RegistrySnapshot::from_records(
            vec![record(&["storefront"])],
            None,
        ));
        registry.complete_refresh(seq, true, None);
        let status = waiter.await.expect("join").expect("refresh");
        assert_eq!(status.tenants, 1);
        assert_eq!(
            registry.snapshot().by_slug["zammam"].features.as_deref(),
            Some(&["storefront".to_string()][..])
        );
    }

    #[tokio::test]
    async fn refresh_now_failed_poll_and_timeout() {
        let registry = TenantRegistry::default();
        registry.mark_poller_alive();
        let poller = registry.clone();
        tokio::spawn(async move {
            poller.refresh_requested().await;
            let seq = poller.begin_refresh();
            poller.complete_refresh(seq, false, Some("registry poll HTTP 500".into()));
        });
        let err = registry
            .refresh_now(std::time::Duration::from_secs(2))
            .await
            .expect_err("failed poll");
        assert_eq!(
            err,
            RegistryRefreshError::Failed("registry poll HTTP 500".into())
        );
        // Alive but never completing: timeout, not a fake success.
        let err = registry
            .refresh_now(std::time::Duration::from_millis(50))
            .await
            .expect_err("timeout");
        assert_eq!(err, RegistryRefreshError::Timeout);
    }
}
