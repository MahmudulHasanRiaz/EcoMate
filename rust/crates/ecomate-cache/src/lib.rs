//! Redis cache + pub/sub (PLAN section 5). Versioned tenant keys
//! `t:{tenant}:v{n}:{namespace}:...` so invalidation is an O(1) version
//! bump — SCAN is never used anywhere in this crate (audit finding).
//! Website-scoped data (Phase 2) uses
//! `t:{tenant}:w:{website}:tpl:{template}@{version}:v{n}:{namespace}:...`
//! so two websites of one tenant — and two template versions of
//! one website — can never share an entry, and invalidating one
//! website never flushes its siblings.
//! Cache is never correctness: every operation returns a typed
//! `CacheError`; `get_or_load` degrades to the loader when Redis is down.

use std::collections::HashMap;
use std::future::Future;
use std::sync::{Arc, Mutex, Weak};
use std::time::Duration;

use redis::AsyncCommands;
use serde::{Serialize, de::DeserializeOwned};

pub const CRATE_NAME: &str = "ecomate-cache";
/// Pub/sub channel for cache invalidation broadcasts (all replicas).
pub const INVALIDATE_CHANNEL: &str = "ecomate:cache:invalidate";
/// Pub/sub channel carrying inbox realtime events produced outside
/// the tenant-api process (worker QUEUED -> SENT/FAILED settle).
/// Payload is the same event JSON `publish_inbox_event` consumes;
/// every tenant-api replica subscribes and fans out to its own
/// sockets, so the sender's tick clears on settle instead of
/// waiting for the client's refetch poll.
pub const INBOX_EVENT_CHANNEL: &str = "ecomate:inbox:event";

#[derive(Debug, thiserror::Error)]
pub enum CacheError {
    #[error("redis error: {0}")]
    Redis(String),
    #[error("invalid cache key segment: {0:?}")]
    InvalidKey(String),
    #[error("cache value (de)serialisation error: {0}")]
    Serde(String),
    #[error("cache config error: {0}")]
    Config(String),
}

impl From<redis::RedisError> for CacheError {
    fn from(e: redis::RedisError) -> Self {
        CacheError::Redis(e.to_string())
    }
}

/// Key segments: bounded, no `:`/`{}`/whitespace so keys stay parseable
/// and one tenant can never forge another's namespace.
fn valid_segment(s: &str) -> bool {
    !s.is_empty()
        && s.len() <= 128
        && s.bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-'))
}

fn check(segment: &str) -> Result<&str, CacheError> {
    if valid_segment(segment) {
        Ok(segment)
    } else {
        Err(CacheError::InvalidKey(segment.to_string()))
    }
}

/// Versioned tenant key: `t:{tenant}:v{version}:{namespace}:{parts...}`.
pub fn tenant_key(
    tenant_id: &str,
    version: u64,
    namespace: &str,
    parts: &[&str],
) -> Result<String, CacheError> {
    let mut key = format!("t:{}:v{}:{}", check(tenant_id)?, version, check(namespace)?);
    for p in parts {
        key.push(':');
        key.push_str(check(p)?);
    }
    Ok(key)
}

/// Versioned global (non-tenant) key: `g:v{version}:{namespace}:{parts...}`.
pub fn global_key(version: u64, namespace: &str, parts: &[&str]) -> Result<String, CacheError> {
    let mut key = format!("g:v{}:{}", version, check(namespace)?);
    for p in parts {
        key.push(':');
        key.push_str(check(p)?);
    }
    Ok(key)
}

/// Version counter key for a tenant namespace (bumped on invalidation).
fn version_key(tenant_id: &str, namespace: &str) -> Result<String, CacheError> {
    Ok(format!("t:{}:ver:{}", check(tenant_id)?, check(namespace)?))
}

/// Versioned website key:
/// `t:{tenant}:w:{website}:tpl:{template}@{template_version}:v{version}:{namespace}:{parts...}`.
/// `template_version` None renders as `unversioned` — still a
/// distinct identity from any pinned version. Every segment is
/// validated like tenant keys, so a website/template id can
/// never forge another website's namespace.
#[allow(clippy::too_many_arguments)]
pub fn website_key(
    tenant_id: &str,
    website_id: &str,
    template_id: &str,
    template_version: Option<&str>,
    version: u64,
    namespace: &str,
    parts: &[&str],
) -> Result<String, CacheError> {
    let template_version = match template_version {
        Some(v) if !v.trim().is_empty() => check(v.trim())?,
        _ => "unversioned",
    };
    let mut key = format!(
        "t:{}:w:{}:tpl:{}@{}:v{}:{}",
        check(tenant_id)?,
        check(website_id)?,
        check(template_id)?,
        template_version,
        version,
        check(namespace)?
    );
    for p in parts {
        key.push(':');
        key.push_str(check(p)?);
    }
    Ok(key)
}

/// Version counter key for a website namespace. Bumping it
/// invalidates only that website's entries (all templates);
/// sibling websites and tenant-level keys are untouched.
fn website_version_key(
    tenant_id: &str,
    website_id: &str,
    namespace: &str,
) -> Result<String, CacheError> {
    Ok(format!(
        "t:{}:w:{}:ver:{}",
        check(tenant_id)?,
        check(website_id)?,
        check(namespace)?
    ))
}

/// Jittered TTL: base ± up to `jitter_pct` percent, seeded by caller
/// entropy so unit tests are deterministic. Never returns zero.
pub fn jittered_ttl(base: Duration, jitter_pct: u8, seed: u64) -> Duration {
    let base_ms = base.as_millis() as u64;
    if base_ms == 0 || jitter_pct == 0 {
        return base.max(Duration::from_millis(1));
    }
    let span = base_ms.saturating_mul(jitter_pct as u64) / 100;
    if span == 0 {
        return base;
    }
    // xorshift64* — jitter only, not security.
    let mut x = seed ^ 0x9E37_79B9_7F4A_7C15;
    x ^= x >> 12;
    x ^= x << 25;
    x ^= x >> 27;
    let r = x.wrapping_mul(0x2545_F491_4F6C_DD1D);
    let offset = r % (2 * span + 1);
    Duration::from_millis((base_ms - span + offset).max(1))
}

fn entropy_seed() -> u64 {
    let u = uuid_seed();
    u ^ (std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_nanos() as u64)
        .unwrap_or(0))
}

fn uuid_seed() -> u64 {
    // Avoid a uuid dep in this crate: process id + a counter is enough
    // combined with the time seed above for TTL jitter.
    use std::sync::atomic::{AtomicU64, Ordering};
    static COUNTER: AtomicU64 = AtomicU64::new(0);
    let n = COUNTER.fetch_add(0x9E37_79B9_7F4A_7C15, Ordering::Relaxed);
    n ^ (std::process::id() as u64).rotate_left(32)
}

/// Redis cache handle. Cheap to clone (connection manager inside).
#[derive(Clone)]
pub struct Cache {
    client: redis::Client,
    conn: redis::aio::ConnectionManager,
    /// In-process single-flight locks per key (stampede protection).
    flights: Arc<Mutex<HashMap<String, Weak<tokio::sync::Mutex<()>>>>>,
}

impl Cache {
    /// Connect from `REDIS_URL`, else `REDIS_HOST`/`REDIS_PORT`/
    /// `REDIS_PASSWORD` (Node env parity, inventory main 69d487c).
    /// Fails typed, never panics; caller decides fail-closed vs degraded.
    pub async fn from_env() -> Result<Self, CacheError> {
        let url = match std::env::var("REDIS_URL") {
            Ok(u) if !u.trim().is_empty() => u,
            _ => {
                let host = std::env::var("REDIS_HOST").unwrap_or_else(|_| "127.0.0.1".into());
                let port = std::env::var("REDIS_PORT").unwrap_or_else(|_| "6379".into());
                match std::env::var("REDIS_PASSWORD") {
                    Ok(p) if !p.is_empty() => {
                        format!("redis://:{}@{}:{}", percent_encode(&p), host, port)
                    }
                    _ => format!("redis://{}:{}", host, port),
                }
            }
        };
        Self::connect(&url).await
    }

    pub async fn connect(url: &str) -> Result<Self, CacheError> {
        let client = redis::Client::open(url)
            .map_err(|e| CacheError::Config(format!("invalid REDIS_URL: {e}")))?;
        let conn = client.get_connection_manager().await?;
        Ok(Self {
            client,
            conn,
            flights: Arc::new(Mutex::new(HashMap::new())),
        })
    }

    pub async fn ping(&self) -> Result<(), CacheError> {
        let mut conn = self.conn.clone();
        let pong: String = redis::cmd("PING").query_async(&mut conn).await?;
        if pong == "PONG" {
            Ok(())
        } else {
            Err(CacheError::Redis(format!("unexpected PING reply: {pong}")))
        }
    }

    pub async fn get_raw(&self, key: &str) -> Result<Option<String>, CacheError> {
        let mut conn = self.conn.clone();
        Ok(conn.get(key).await?)
    }

    pub async fn set_raw(&self, key: &str, value: &str, ttl: Duration) -> Result<(), CacheError> {
        let mut conn = self.conn.clone();
        let ms = jittered_ttl(ttl, 10, entropy_seed()).as_millis() as u64;
        conn.set_ex::<_, _, ()>(key, value, ms.div_ceil(1000).max(1))
            .await?;
        Ok(())
    }

    pub async fn delete(&self, key: &str) -> Result<u64, CacheError> {
        let mut conn = self.conn.clone();
        Ok(conn.del(key).await?)
    }

    pub async fn get_json<T: DeserializeOwned>(&self, key: &str) -> Result<Option<T>, CacheError> {
        match self.get_raw(key).await? {
            None => Ok(None),
            Some(raw) => serde_json::from_str(&raw)
                .map(Some)
                .map_err(|e| CacheError::Serde(e.to_string())),
        }
    }

    pub async fn set_json<T: Serialize>(
        &self,
        key: &str,
        value: &T,
        ttl: Duration,
    ) -> Result<(), CacheError> {
        let raw = serde_json::to_string(value).map_err(|e| CacheError::Serde(e.to_string()))?;
        self.set_raw(key, &raw, ttl).await
    }

    /// Current version for a tenant namespace (starts at 1).
    pub async fn current_version(
        &self,
        tenant_id: &str,
        namespace: &str,
    ) -> Result<u64, CacheError> {
        let mut conn = self.conn.clone();
        let v: Option<u64> = conn.get(version_key(tenant_id, namespace)?).await?;
        Ok(v.unwrap_or(1))
    }

    /// O(1) invalidation: bump version (old keys orphaned to TTL expiry)
    /// and broadcast so other replicas drop in-process copies.
    pub async fn invalidate_tenant_namespace(
        &self,
        tenant_id: &str,
        namespace: &str,
    ) -> Result<u64, CacheError> {
        let mut conn = self.conn.clone();
        let new_version: u64 = conn.incr(version_key(tenant_id, namespace)?, 1).await?;
        let payload = serde_json::json!({
            "tenantId": tenant_id, "namespace": namespace, "version": new_version
        })
        .to_string();
        let _: u64 = conn.publish(INVALIDATE_CHANNEL, payload).await?;
        Ok(new_version)
    }

    /// Current version for a website namespace (starts at 1).
    pub async fn current_website_version(
        &self,
        tenant_id: &str,
        website_id: &str,
        namespace: &str,
    ) -> Result<u64, CacheError> {
        let mut conn = self.conn.clone();
        let v: Option<u64> = conn
            .get(website_version_key(tenant_id, website_id, namespace)?)
            .await?;
        Ok(v.unwrap_or(1))
    }

    /// O(1) website invalidation: bump only this website's
    /// namespace version and broadcast with the website id so
    /// other replicas drop only that website's in-process copies.
    pub async fn invalidate_website_namespace(
        &self,
        tenant_id: &str,
        website_id: &str,
        namespace: &str,
    ) -> Result<u64, CacheError> {
        let mut conn = self.conn.clone();
        let new_version: u64 = conn
            .incr(website_version_key(tenant_id, website_id, namespace)?, 1)
            .await?;
        let payload = serde_json::json!({
            "tenantId": tenant_id, "websiteId": website_id,
            "namespace": namespace, "version": new_version
        })
        .to_string();
        let _: u64 = conn.publish(INVALIDATE_CHANNEL, payload).await?;
        Ok(new_version)
    }

    /// Publish to any channel (WS topics / worker signals mirror here).
    pub async fn publish(&self, channel: &str, payload: &str) -> Result<u64, CacheError> {
        let mut conn = self.conn.clone();
        Ok(conn.publish(channel, payload).await?)
    }

    /// Subscribe helper: dedicated pub/sub connection (never the pooled
    /// command connection). Caller drives `on_message` stream; handlers
    /// must be idempotent (at-least-once, PLAN section 5).
    pub async fn subscribe(&self, channels: &[&str]) -> Result<redis::aio::PubSub, CacheError> {
        let mut pubsub = self.client.get_async_pubsub().await?;
        for ch in channels {
            pubsub.subscribe(*ch).await?;
        }
        Ok(pubsub)
    }

    /// Best-effort distributed lock (`SET NX PX`): true when this
    /// caller holds `key` under `token` for `ttl`. Used to serialise
    /// inbox provider sends per conversation once the inbox-send
    /// queue runs concurrent jobs; expiry is the crash heal, so
    /// callers must finish (or re-check state) well inside `ttl`.
    pub async fn try_lock(
        &self,
        key: &str,
        token: &str,
        ttl: Duration,
    ) -> Result<bool, CacheError> {
        let mut conn = self.conn.clone();
        let reply: Option<String> = redis::cmd("SET")
            .arg(key)
            .arg(token)
            .arg("NX")
            .arg("PX")
            .arg(ttl.as_millis() as u64)
            .query_async(&mut conn)
            .await?;
        Ok(reply.is_some())
    }

    /// Release a lock only if `token` still owns it (compare-and-del,
    /// so an expired-then-reacquired lock is never stolen back).
    pub async fn unlock(&self, key: &str, token: &str) -> Result<(), CacheError> {
        let mut conn = self.conn.clone();
        // Plain EVAL: redis::Script needs the `script` feature,
        // which this workspace deliberately does not enable.
        let _: i64 = redis::cmd("EVAL")
            .arg(
                "if redis.call('get', KEYS[1]) == ARGV[1] then \
                 return redis.call('del', KEYS[1]) else return 0 end",
            )
            .arg(1)
            .arg(key)
            .arg(token)
            .query_async(&mut conn)
            .await?;
        Ok(())
    }

    fn flight_lock(&self, key: &str) -> Arc<tokio::sync::Mutex<()>> {
        let mut map = match self.flights.lock() {
            Ok(m) => m,
            Err(poisoned) => poisoned.into_inner(),
        };
        if let Some(existing) = map.get(key).and_then(Weak::upgrade) {
            return existing;
        }
        let lock = Arc::new(tokio::sync::Mutex::new(()));
        map.insert(key.to_string(), Arc::downgrade(&lock));
        lock
    }

    /// Cache-aside with single-flight + degraded mode:
    /// hit -> value; miss -> one loader runs, waiters re-check cache;
    /// Redis error at any point -> loader result directly (DB is truth),
    /// error logged, never propagated as request failure.
    pub async fn get_or_load<T, F, Fut>(
        &self,
        key: &str,
        ttl: Duration,
        loader: F,
    ) -> Result<T, CacheError>
    where
        T: Serialize + DeserializeOwned + Clone,
        F: FnOnce() -> Fut,
        Fut: Future<Output = Result<T, CacheError>>,
    {
        match self.get_json::<T>(key).await {
            Ok(Some(v)) => return Ok(v),
            Ok(None) => {}
            Err(e) => {
                tracing::warn!(key, error = %e, "cache read failed; degraded to loader");
                return loader().await;
            }
        }
        let lock = self.flight_lock(key);
        let _guard = lock.lock().await;
        // Double-check: a concurrent loader may have filled it.
        if let Ok(Some(v)) = self.get_json::<T>(key).await {
            return Ok(v);
        }
        let value = loader().await?;
        if let Err(e) = self.set_json(key, &value, ttl).await {
            tracing::warn!(key, error = %e, "cache write failed; serving loaded value");
        }
        Ok(value)
    }
}

fn percent_encode(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    for b in s.bytes() {
        if b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.' | b'~') {
            out.push(b as char);
        } else {
            out.push_str(&format!("%{:02X}", b));
        }
    }
    out
}

#[cfg(test)]
#[allow(clippy::panic, clippy::expect_used, clippy::unwrap_used)]
mod tests {
    use super::*;

    #[test]
    fn tenant_key_format() {
        assert_eq!(
            tenant_key("tenant-1", 3, "settings", &["store", "42"]).unwrap(),
            "t:tenant-1:v3:settings:store:42"
        );
        assert_eq!(global_key(1, "domains", &["x"]).unwrap(), "g:v1:domains:x");
    }

    #[test]
    fn website_key_identity_never_collides_across_websites_or_templates() {
        let a = website_key("t-1", "w-a", "classic", Some("1"), 3, "config", &[]).unwrap();
        let b = website_key("t-1", "w-b", "classic", Some("1"), 3, "config", &[]).unwrap();
        let a_v2 = website_key("t-1", "w-a", "classic", Some("2"), 3, "config", &[]).unwrap();
        let a_essential =
            website_key("t-1", "w-a", "essential", Some("1"), 3, "config", &[]).unwrap();
        let a_unversioned = website_key("t-1", "w-a", "classic", None, 3, "config", &[]).unwrap();
        assert_eq!(a, "t:t-1:w:w-a:tpl:classic@1:v3:config");
        assert_ne!(a, b, "website B must never share website A's entry");
        assert_ne!(a, a_v2, "template version is part of identity");
        assert_ne!(a, a_essential, "template is part of identity");
        assert_ne!(a, a_unversioned);
        // Website invalidation counter is per website too.
        assert_ne!(
            website_version_key("t-1", "w-a", "config").unwrap(),
            website_version_key("t-1", "w-b", "config").unwrap()
        );
        assert!(website_key("t-1", "w:a", "classic", None, 1, "config", &[]).is_err());
        assert!(website_key("t-1", "w-a", "classic", Some("1:evil"), 1, "config", &[]).is_err());
    }

    #[test]
    fn key_injection_rejected() {
        assert!(tenant_key("a:b", 1, "s", &[]).is_err());
        assert!(tenant_key("t", 1, "s", &["{evil}"]).is_err());
        assert!(tenant_key("", 1, "s", &[]).is_err());
        assert!(tenant_key("t", 1, "has space", &[]).is_err());
    }

    #[test]
    fn jitter_within_bounds_and_deterministic() {
        let base = Duration::from_secs(100);
        for seed in 0..1000u64 {
            let ttl = jittered_ttl(base, 10, seed);
            assert!(ttl >= Duration::from_secs(90) && ttl <= Duration::from_secs(110));
        }
        assert_eq!(jittered_ttl(base, 10, 42), jittered_ttl(base, 10, 42));
        assert_eq!(jittered_ttl(base, 0, 42), base);
        assert!(jittered_ttl(Duration::ZERO, 10, 1) >= Duration::from_millis(1));
    }

    #[test]
    fn percent_encoding() {
        assert_eq!(percent_encode("p@ss:w/rd"), "p%40ss%3Aw%2Frd");
    }
}
