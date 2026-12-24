//! Central auth HTTP client — Node `CentralAuthClient`
//! (main `69d487c`), Phase-1 contract: Rust tenant-api validates
//! sessions against Node auth over HTTP, exactly as Node does.
//!
//! - `GET /api/better-auth/get-session?disableCookieCache=true`,
//!   Cookie + tenant Host + synthesized Origin forwarded (without
//!   the tenant Host the auth service fails closed 500).
//! - Session cache: 45 s positive / 5 s negative, keyed by
//!   SHA-256(session token); outages never cached; in-flight dedupe.
//! - Membership: `/internal/membership` first when the internal
//!   secret is set (404 = older auth-service, fall back to BA
//!   get-full-organization path in Node — see unknowns), cached
//!   45 s both ways, stale-positive served up to 5 min on outage.
//! - Org list: 45 s positive / 5 s empty, stale up to 5 min.
//! - 10 s timeout; 429/5xx = 503 AUTH_UPSTREAM_UNAVAILABLE,
//!   transport error = 503 plain detail. Fail closed always.

use std::collections::HashMap;
use std::sync::Arc;
use std::time::{Duration, Instant};

use sha2::{Digest, Sha256};
use tokio::sync::Mutex;

use super::errors::GuardError;
use super::session::{CentralOrganization, CentralSession, session_token_from_cookie};

const SESSION_POSITIVE_TTL: Duration = Duration::from_secs(45);
const SESSION_NEGATIVE_TTL: Duration = Duration::from_secs(5);
const MEMBER_TTL: Duration = Duration::from_secs(45);
const ORG_LIST_POSITIVE_TTL: Duration = Duration::from_secs(45);
const ORG_LIST_EMPTY_TTL: Duration = Duration::from_secs(5);
const STALE_WINDOW: Duration = Duration::from_secs(300);
const REQUEST_TIMEOUT: Duration = Duration::from_secs(10);

#[derive(Clone)]
struct Cached<T> {
    value: T,
    expires_at: Instant,
    stale_until: Instant,
}

type CacheMap<T> = Arc<Mutex<HashMap<String, Cached<T>>>>;
type FlightMap = Arc<Mutex<HashMap<String, Arc<Mutex<()>>>>>;

/// Client configuration (env parity: AUTH_INTERNAL_URL →
/// AUTH_SERVICE_URL → `http://auth:4200`; INTERNAL_SERVICE_SECRET).
#[derive(Clone)]
pub struct CentralAuthConfig {
    /// Base URL, no trailing slash.
    pub base_url: String,
    /// Shared internal secret, when configured.
    pub internal_secret: Option<String>,
}

impl CentralAuthConfig {
    /// From process env, Node resolution order.
    pub fn from_env() -> Self {
        let raw = std::env::var("AUTH_INTERNAL_URL")
            .ok()
            .filter(|v| !v.is_empty())
            .or_else(|| {
                std::env::var("AUTH_SERVICE_URL")
                    .ok()
                    .filter(|v| !v.is_empty())
            })
            .unwrap_or_else(|| "http://auth:4200".to_string());
        Self {
            base_url: raw.trim_end_matches('/').to_string(),
            internal_secret: std::env::var("INTERNAL_SERVICE_SECRET")
                .ok()
                .filter(|v| !v.is_empty()),
        }
    }
}

/// HTTP client + caches. Clone-cheap; one per process.
#[derive(Clone)]
pub struct CentralAuthClient {
    config: CentralAuthConfig,
    http: reqwest::Client,
    session_cache: CacheMap<Option<Arc<CentralSession>>>,
    member_cache: CacheMap<Option<String>>,
    org_list_cache: CacheMap<Vec<CentralOrganization>>,
    flights: FlightMap,
}

impl CentralAuthClient {
    /// Build with explicit config (tests point at a local stub).
    pub fn new(config: CentralAuthConfig) -> Self {
        let http = reqwest::Client::builder()
            .timeout(REQUEST_TIMEOUT)
            .pool_max_idle_per_host(32)
            .build()
            .unwrap_or_else(|_| reqwest::Client::new());
        Self {
            config,
            http,
            session_cache: Arc::new(Mutex::new(HashMap::new())),
            member_cache: Arc::new(Mutex::new(HashMap::new())),
            org_list_cache: Arc::new(Mutex::new(HashMap::new())),
            flights: Arc::new(Mutex::new(HashMap::new())),
        }
    }

    /// Build from env (Node defaults).
    pub fn from_env() -> Self {
        Self::new(CentralAuthConfig::from_env())
    }

    fn cache_key(token: &str) -> String {
        let digest = Sha256::digest(token.as_bytes());
        digest.iter().map(|b| format!("{b:02x}")).collect()
    }

    async fn flight(&self, key: &str) -> Arc<Mutex<()>> {
        let mut flights = self.flights.lock().await;
        flights
            .entry(key.to_string())
            .or_insert_with(|| Arc::new(Mutex::new(())))
            .clone()
    }

    fn request(
        &self,
        path: &str,
        cookie: Option<&str>,
        host: Option<&str>,
        internal: bool,
        correlation_id: Option<&str>,
    ) -> reqwest::RequestBuilder {
        let mut req = self
            .http
            .get(format!("{}{path}", self.config.base_url))
            .header("Accept", "application/json");
        if let Some(cookie) = cookie {
            req = req.header("Cookie", cookie);
        }
        if let Some(host) = host {
            // Host must be the tenant host (auth baseURL allowlist);
            // Origin synthesized for BA's origin check on non-GET.
            req = req.header("Host", host);
            let host_no_port = host.split(':').next().unwrap_or(host);
            let scheme = if host_no_port == "localhost" || host_no_port == "127.0.0.1" {
                "http"
            } else {
                "https"
            };
            req = req.header("Origin", format!("{scheme}://{host}"));
        }
        if internal && let Some(secret) = &self.config.internal_secret {
            req = req.header("x-platform-service-token", secret);
        }
        if let Some(id) = correlation_id {
            req = req.header("x-correlation-id", id);
        }
        req
    }

    /// Verify the session cookie. `Ok(None)` = no/invalid session;
    /// `Err` = outage (fail closed, never cached).
    pub async fn get_session(
        &self,
        cookie: Option<&str>,
        host: Option<&str>,
        correlation_id: Option<&str>,
    ) -> Result<Option<Arc<CentralSession>>, GuardError> {
        let Some(token) = session_token_from_cookie(cookie) else {
            return Ok(None);
        };
        let key = Self::cache_key(&token);
        if let Some(hit) = fresh(&self.session_cache, &key).await {
            return Ok(hit);
        }
        let flight = self.flight(&format!("session:{key}")).await;
        let _guard = flight.lock().await;
        if let Some(hit) = fresh(&self.session_cache, &key).await {
            return Ok(hit);
        }
        let session = self.fetch_session(cookie, host, correlation_id).await?;
        let ttl = if session.is_some() {
            SESSION_POSITIVE_TTL
        } else {
            SESSION_NEGATIVE_TTL
        };
        store(&self.session_cache, key, session.clone(), ttl).await;
        Ok(session)
    }

    async fn fetch_session(
        &self,
        cookie: Option<&str>,
        host: Option<&str>,
        correlation_id: Option<&str>,
    ) -> Result<Option<Arc<CentralSession>>, GuardError> {
        let resp = self
            .request(
                "/api/better-auth/get-session?disableCookieCache=true",
                cookie,
                host,
                false,
                correlation_id,
            )
            .send()
            .await
            .map_err(|e| GuardError::auth_unavailable_detail(&e.to_string()))?;
        if resp.status().as_u16() >= 500 || resp.status().as_u16() == 429 {
            tracing::warn!(
                status = resp.status().as_u16(),
                "central_auth.get_session_upstream_error"
            );
            return Err(GuardError::auth_upstream_unavailable());
        }
        if resp.status().as_u16() >= 400 {
            // 4xx (origin/host/rate) was silently read as
            // "no session" — name it (status only, no cookie).
            tracing::warn!(
                status = resp.status().as_u16(),
                "central_auth.get_session_rejected"
            );
        }
        let value: serde_json::Value = resp.json().await.unwrap_or(serde_json::Value::Null);
        if value.get("session").is_some_and(|s| !s.is_null()) {
            let session: CentralSession = serde_json::from_value(value)
                .map_err(|_| GuardError::auth_upstream_unavailable())?;
            Ok(Some(Arc::new(session)))
        } else {
            Ok(None)
        }
    }

    /// Orgs the session user belongs to. 401 → empty; outage → Err,
    /// with stale-positive served inside the 5 min window.
    pub async fn list_organizations(
        &self,
        cookie: Option<&str>,
        host: Option<&str>,
        correlation_id: Option<&str>,
    ) -> Result<Vec<CentralOrganization>, GuardError> {
        let Some(token) = session_token_from_cookie(cookie) else {
            return self.fetch_organizations(cookie, host, correlation_id).await;
        };
        let key = Self::cache_key(&token);
        if let Some(hit) = fresh(&self.org_list_cache, &key).await {
            return Ok(hit);
        }
        let flight = self.flight(&format!("orgs:{key}")).await;
        let _guard = flight.lock().await;
        if let Some(hit) = fresh(&self.org_list_cache, &key).await {
            return Ok(hit);
        }
        match self.fetch_organizations(cookie, host, correlation_id).await {
            Ok(orgs) => {
                let ttl = if orgs.is_empty() {
                    ORG_LIST_EMPTY_TTL
                } else {
                    ORG_LIST_POSITIVE_TTL
                };
                store(&self.org_list_cache, key, orgs.clone(), ttl).await;
                Ok(orgs)
            }
            Err(e) => match stale(&self.org_list_cache, &key).await {
                Some(orgs) if !orgs.is_empty() => Ok(orgs),
                _ => Err(e),
            },
        }
    }

    async fn fetch_organizations(
        &self,
        cookie: Option<&str>,
        host: Option<&str>,
        correlation_id: Option<&str>,
    ) -> Result<Vec<CentralOrganization>, GuardError> {
        let resp = self
            .request(
                "/api/better-auth/organization/list?disableCookieCache=true",
                cookie,
                host,
                false,
                correlation_id,
            )
            .send()
            .await
            .map_err(|e| GuardError::auth_unavailable_detail(&e.to_string()))?;
        if resp.status().as_u16() == 401 {
            return Ok(Vec::new());
        }
        if !resp.status().is_success() {
            return Err(GuardError::auth_upstream_unavailable());
        }
        resp.json::<Vec<CentralOrganization>>()
            .await
            .map_err(|_| GuardError::auth_upstream_unavailable())
    }

    /// Org role for `user_id` in `org_id`, or None when not a member.
    /// Checked on every staff request (45 s cache both ways, stale
    /// positive on outage). Outage without stale = Err, never
    /// silently "not a member".
    pub async fn get_organization_member(
        &self,
        cookie: Option<&str>,
        _host: Option<&str>,
        org_id: &str,
        user_id: &str,
        correlation_id: Option<&str>,
    ) -> Result<Option<String>, GuardError> {
        let Some(token) = session_token_from_cookie(cookie) else {
            return self.fetch_member(org_id, user_id, correlation_id).await;
        };
        let key = format!("{}:{org_id}:{user_id}", Self::cache_key(&token));
        if let Some(hit) = fresh(&self.member_cache, &key).await {
            return Ok(hit);
        }
        let flight = self.flight(&format!("member:{key}")).await;
        let _guard = flight.lock().await;
        if let Some(hit) = fresh(&self.member_cache, &key).await {
            return Ok(hit);
        }
        match self.fetch_member(org_id, user_id, correlation_id).await {
            Ok(role) => {
                store(&self.member_cache, key, role.clone(), MEMBER_TTL).await;
                Ok(role)
            }
            Err(e) => match stale(&self.member_cache, &key).await {
                Some(Some(role)) => Ok(Some(role)),
                _ => Err(e),
            },
        }
    }

    async fn fetch_member(
        &self,
        org_id: &str,
        user_id: &str,
        correlation_id: Option<&str>,
    ) -> Result<Option<String>, GuardError> {
        // Internal endpoint first (Node fetchOrganizationMemberInternal);
        // no secret or 404 (older auth-service) → Node falls back to the
        // BA get-full-organization read, not yet ported: fail closed
        // with the same message getMemberRoleInternal uses.
        if self.config.internal_secret.is_none() {
            return Err(GuardError::unavailable_message(
                "Central auth service cannot resolve org membership (missing INTERNAL_SERVICE_SECRET or auth-service predates /internal/membership)",
            ));
        }
        let path = format!(
            "/internal/membership?organizationId={}&userId={}",
            url_encode(org_id),
            url_encode(user_id)
        );
        let resp = self
            .request(&path, None, None, true, correlation_id)
            .send()
            .await
            .map_err(|_| GuardError::auth_upstream_unavailable())?;
        match resp.status().as_u16() {
            200 => {
                let value: serde_json::Value = resp.json().await.unwrap_or(serde_json::Value::Null);
                Ok(value
                    .get("role")
                    .and_then(|r| r.as_str())
                    .map(str::to_string))
            }
            404 => Err(GuardError::unavailable_message(
                "Central auth service cannot resolve org membership (missing INTERNAL_SERVICE_SECRET or auth-service predates /internal/membership)",
            )),
            _ => Err(GuardError::auth_upstream_unavailable()),
        }
    }
}

async fn fresh<T: Clone>(cache: &CacheMap<T>, key: &str) -> Option<T> {
    let map = cache.lock().await;
    map.get(key)
        .filter(|c| c.expires_at > Instant::now())
        .map(|c| c.value.clone())
}

async fn stale<T: Clone>(cache: &CacheMap<T>, key: &str) -> Option<T> {
    let map = cache.lock().await;
    map.get(key)
        .filter(|c| c.stale_until > Instant::now())
        .map(|c| c.value.clone())
}

async fn store<T>(cache: &CacheMap<T>, key: String, value: T, ttl: Duration) {
    let now = Instant::now();
    cache.lock().await.insert(
        key,
        Cached {
            value,
            expires_at: now + ttl,
            stale_until: now + STALE_WINDOW,
        },
    );
}

/// `encodeURIComponent` for query values.
fn url_encode(value: &str) -> String {
    let mut out = String::new();
    for b in value.bytes() {
        match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => {
                out.push(b as char)
            }
            _ => out.push_str(&format!("%{b:02X}")),
        }
    }
    out
}
