//! Tenant registry poller (TENANT-RESOLUTION.md §1): tenant-api polls
//! saas-api `GET {PLATFORM_API_URL}/internal/tenants/registry` every
//! `TENANT_REGISTRY_REFRESH_MS` (default 60s) with
//! `x-platform-service-token: INTERNAL_SERVICE_SECRET`. Disabled when
//! either env is missing (Node parity); last-known-good snapshot is
//! kept on any failure. Entitlement fingerprint change publishes
//! Redis `ecomate:registry:changed` for multi-replica fanout
//! (publish only — no subscriber yet; other replicas converge on
//! their next poll). POST /entitlements/refresh wakes this loop
//! via TenantRegistry::refresh_now and awaits the swap, so a
//! console toggle lands immediately on the receiving replica.

use std::collections::hash_map::DefaultHasher;
use std::hash::{Hash, Hasher};
use std::time::Duration;

use ecomate_api::tenant_middleware::{RegistrySnapshot, TenantRegistry};
use ecomate_cache::Cache;
use ecomate_core::config::{env_string, env_u64};
use ecomate_domain::tenancy::{QuotaPlatform, TenantRecord};
use serde_json::Value;

/// Redis channel for registry-change fanout (TENANT-RESOLUTION.md §3).
const REGISTRY_CHANGED_CHANNEL: &str = "ecomate:registry:changed";

/// Spawn the poller task; returns immediately. No-op (with a warning)
/// when the platform URL or internal secret is not configured.
pub fn spawn_poller(registry: TenantRegistry, cache: Option<Cache>) {
    let base = env_string("PLATFORM_API_URL", "");
    let secret = env_string("INTERNAL_SERVICE_SECRET", "");
    if base.trim().is_empty() || secret.trim().is_empty() {
        tracing::warn!(
            "tenant registry poller disabled: PLATFORM_API_URL / INTERNAL_SERVICE_SECRET missing (Node parity)"
        );
        return;
    }
    let interval_ms = env_u64("TENANT_REGISTRY_REFRESH_MS", 60_000).unwrap_or(60_000);
    let url = format!("{}/internal/tenants/registry", base.trim_end_matches('/'));
    spawn_poller_at(
        registry,
        cache,
        url,
        secret,
        Duration::from_millis(interval_ms.max(1_000)),
    );
}

/// Poll loop proper (env-free so tests drive it against a local
/// platform stub). First poll runs immediately at boot.
fn spawn_poller_at(
    registry: TenantRegistry,
    cache: Option<Cache>,
    url: String,
    secret: String,
    interval: Duration,
) {
    registry.mark_poller_alive();
    tokio::spawn(async move {
        let client = reqwest::Client::builder()
            .timeout(Duration::from_secs(10))
            .build()
            .unwrap_or_else(|_| reqwest::Client::new());
        let mut fingerprint: u64 = 0;
        loop {
            let seq = registry.begin_refresh();
            match poll_once(&client, &url, &secret).await {
                Ok((records, fp)) => {
                    let count = records.len();
                    let changed = fp != fingerprint;
                    registry.replace(RegistrySnapshot::from_records(records, None));
                    if changed {
                        fingerprint = fp;
                        tracing::info!(tenants = count, "tenant registry refreshed (changed)");
                        if let Some(cache) = &cache {
                            let _ = cache
                                .publish(REGISTRY_CHANGED_CHANNEL, &fp.to_string())
                                .await;
                        }
                    } else {
                        tracing::debug!(tenants = count, "tenant registry refreshed");
                    }
                    registry.complete_refresh(seq, changed, None);
                }
                Err(e) => {
                    // Last-known-good stays in place (Node parity).
                    // Error text carries status/URL only, never the
                    // secret (header, not URL).
                    tracing::warn!(error = %e, "tenant registry poll failed; keeping last-known-good");
                    registry.complete_refresh(seq, false, Some(e.to_string()));
                }
            }
            tokio::select! {
                _ = tokio::time::sleep(interval) => {}
                _ = registry.refresh_requested() => {}
            }
        }
    });
}

async fn poll_once(
    client: &reqwest::Client,
    url: &str,
    secret: &str,
) -> anyhow::Result<(Vec<TenantRecord>, u64)> {
    let resp = client
        .get(url)
        .header("x-platform-service-token", secret)
        .send()
        .await?;
    let status = resp.status();
    if !status.is_success() {
        anyhow::bail!("registry poll HTTP {status}");
    }
    let body: Value = resp.json().await?;
    let tenants = body
        .get("tenants")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    let mut hasher = DefaultHasher::new();
    serde_json::to_string(&tenants)
        .unwrap_or_default()
        .hash(&mut hasher);
    let records = tenants.iter().filter_map(parse_record).collect();
    Ok((records, hasher.finish()))
}

/// Map one registry payload record (platform `registry_record` shape)
/// onto the domain record the middleware/guard consume. Unknown or
/// missing fields degrade to empty/None — never invented.
fn parse_record(v: &Value) -> Option<TenantRecord> {
    let id = v.get("id")?.as_str()?.to_string();
    let slug = v.get("slug")?.as_str()?.to_string();
    let strings = |key: &str| -> Vec<String> {
        v.get(key)
            .and_then(Value::as_array)
            .map(|a| {
                a.iter()
                    .filter_map(|x| x.as_str().map(str::to_string))
                    .collect()
            })
            .unwrap_or_default()
    };
    let features = v
        .pointer("/plan/features")
        .and_then(Value::as_array)
        .map(|a| {
            a.iter()
                .filter_map(|x| x.as_str().map(str::to_string))
                .collect::<Vec<_>>()
        });
    Some(TenantRecord {
        id,
        slug,
        name: v.get("name").and_then(Value::as_str).map(str::to_string),
        status: v
            .get("status")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .to_string(),
        hosts: strings("hosts"),
        main_host: v
            .get("mainHost")
            .and_then(Value::as_str)
            .map(str::to_string),
        redirect_hosts: strings("redirectHosts"),
        is_system: v.get("isSystem").and_then(Value::as_bool).unwrap_or(false),
        features,
        subscription_status: v
            .pointer("/subscription/status")
            .and_then(Value::as_str)
            .map(str::to_string),
        grace_ends_at_ms: v
            .get("graceEndsAt")
            .and_then(Value::as_str)
            .and_then(iso_to_ms),
        plan_name: v
            .pointer("/plan/name")
            .and_then(Value::as_str)
            .map(str::to_string),
        // Node registry-sync validUntil: subscription
        // currentPeriodEnd ?? tenant trialEndsAt ?? graceEndsAt.
        valid_until_ms: v
            .pointer("/subscription/currentPeriodEnd")
            .and_then(Value::as_str)
            .or_else(|| v.get("trialEndsAt").and_then(Value::as_str))
            .or_else(|| v.get("graceEndsAt").and_then(Value::as_str))
            .and_then(iso_to_ms),
        blocked_areas: strings("blockedAreas"),
        limits: parse_limits(v),
        quota: parse_quota(v),
    })
}

/// Plan limits (`plan.limits` object) with Node coerceLimit
/// semantics: only finite non-negative numbers are limits (floored);
/// anything else is unlimited and dropped, never a lockout typo.
fn parse_limits(v: &Value) -> Vec<(String, i64)> {
    let Some(obj) = v.pointer("/plan/limits").and_then(Value::as_object) else {
        return Vec::new();
    };
    obj.iter()
        .filter_map(|(key, value)| {
            let n = value.as_f64()?;
            if !n.is_finite() || n < 0.0 {
                return None;
            }
            Some((key.clone(), n.floor() as i64))
        })
        .collect()
}

/// Platform quota (`quotaState` object); absent/null = no metering.
fn parse_quota(v: &Value) -> Option<QuotaPlatform> {
    let q = v.get("quotaState")?.as_object()?;
    Some(QuotaPlatform {
        included: q.get("included").and_then(Value::as_i64),
        pos_grace_orders: q.get("posGraceOrders").and_then(Value::as_i64).unwrap_or(0),
        postpaid: q.get("postpaid").and_then(Value::as_bool).unwrap_or(false),
        period_start_ms: q
            .get("periodStart")
            .and_then(Value::as_str)
            .and_then(iso_to_ms),
        period_end_ms: q
            .get("periodEnd")
            .and_then(Value::as_str)
            .and_then(iso_to_ms),
    })
}

/// ISO-8601/RFC3339 timestamp -> epoch milliseconds.
fn iso_to_ms(raw: &str) -> Option<i64> {
    let parsed =
        time::OffsetDateTime::parse(raw, &time::format_description::well_known::Rfc3339).ok()?;
    i64::try_from(parsed.unix_timestamp_nanos() / 1_000_000).ok()
}

#[cfg(test)]
#[allow(clippy::panic, clippy::expect_used, clippy::unwrap_used)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn parse_registry_record_shape() {
        let v = json!({
            "id": "11111111-1111-4111-8111-111111111111",
            "slug": "zammam",
            "name": "ZAMMAM",
            "status": "ACTIVE",
            "isSystem": false,
            "graceEndsAt": "2027-01-01T00:00:00Z",
            "hosts": ["zammam.example.com"],
            "mainHost": "zammam.example.com",
            "redirectHosts": [],
            "subscription": {"status": "ACTIVE", "currentPeriodEnd": "2027-02-01T00:00:00Z"},
            "plan": {"name": "Advanced", "features": ["storefront", "admin_orders"],
                     "limits": {"products": 500.9, "warehouses": -1, "staff_users": "x"}},
            "blockedAreas": [],
            "quotaState": {"included": 1500, "posGraceOrders": 20, "postpaid": false,
                           "periodStart": "2026-12-01T00:00:00Z",
                           "periodEnd": "2027-01-01T00:00:00Z"}
        });
        let r = parse_record(&v).expect("record");
        assert_eq!(r.slug, "zammam");
        assert_eq!(r.subscription_status.as_deref(), Some("ACTIVE"));
        assert_eq!(
            r.features.as_deref(),
            Some(&["storefront".to_string(), "admin_orders".to_string()][..])
        );
        assert_eq!(r.grace_ends_at_ms, Some(1_798_761_600_000));
        assert_eq!(r.plan_name.as_deref(), Some("Advanced"));
        assert_eq!(r.valid_until_ms, Some(1_801_440_000_000));
        // coerceLimit: floored finite non-negative only; -1 and
        // non-number drop to unlimited.
        assert_eq!(r.limit("products"), Some(500));
        assert_eq!(r.limit("warehouses"), None);
        assert_eq!(r.limit("staff_users"), None);
        let quota = r.quota.expect("quota");
        assert_eq!(quota.included, Some(1500));
        assert_eq!(quota.pos_grace_orders, 20);
        assert!(!quota.postpaid);
        assert!(parse_record(&json!({"slug": "x"})).is_none());
    }

    /// End-to-end: stub platform registry -> poller -> snapshot.
    /// Boot poll loads pos; console toggle removes it; refresh_now
    /// (the entitlements handler path) reflects it immediately;
    /// platform 500 then keeps last-known-good and errors honestly.
    #[tokio::test]
    async fn refresh_now_refetches_and_swaps_snapshot() {
        use std::io::{Read, Write};
        use std::sync::{Arc, Mutex};
        // (features, http_status) the stub currently serves.
        let served = Arc::new(Mutex::new((vec!["storefront", "pos"], 200u16)));
        let listener = std::net::TcpListener::bind("127.0.0.1:0").expect("bind");
        let addr = listener.local_addr().expect("addr");
        let stub_state = Arc::clone(&served);
        std::thread::spawn(move || {
            for stream in listener.incoming() {
                let Ok(mut stream) = stream else { break };
                let mut buf = [0u8; 4096];
                let n = stream.read(&mut buf).unwrap_or(0);
                let req = String::from_utf8_lossy(&buf[..n]).to_lowercase();
                assert!(
                    req.contains("x-platform-service-token: test-secret"),
                    "poller must send the platform token: {req}"
                );
                let (features, status) = stub_state.lock().expect("lock").clone();
                let body = json!({"tenants": [{
                    "id": "11111111-1111-4111-8111-111111111111",
                    "slug": "zammam", "name": "ZAMMAM", "status": "ACTIVE",
                    "hosts": [], "redirectHosts": [], "blockedAreas": [],
                    "plan": {"features": features, "limits": {}}
                }]})
                .to_string();
                let _ = write!(
                    stream,
                    "HTTP/1.1 {status} X\r\ncontent-type: application/json\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{body}",
                    body.len()
                );
            }
        });

        let registry = TenantRegistry::default();
        spawn_poller_at(
            registry.clone(),
            None,
            format!("http://{addr}/internal/tenants/registry"),
            "test-secret".into(),
            Duration::from_secs(60),
        );
        // Boot poll lands pos.
        let status = registry
            .refresh_now(Duration::from_secs(5))
            .await
            .expect("boot refresh");
        assert_eq!(status.tenants, 1);
        assert_eq!(
            registry.snapshot().by_slug["zammam"].features.as_deref(),
            Some(&["storefront".to_string(), "pos".to_string()][..])
        );

        // Console toggles pos off; push refresh reflects instantly.
        served.lock().expect("lock").0 = vec!["storefront"];
        // changed is vs the previous sync and an already-queued
        // poll may land the toggle first, so assert the snapshot
        // (the contract), not the flag, here.
        let _status = registry
            .refresh_now(Duration::from_secs(5))
            .await
            .expect("toggle refresh");
        assert_eq!(
            registry.snapshot().by_slug["zammam"].features.as_deref(),
            Some(&["storefront".to_string()][..])
        );

        // Platform down: honest error, last-known-good kept.
        served.lock().expect("lock").1 = 500;
        let err = registry
            .refresh_now(Duration::from_secs(5))
            .await
            .expect_err("platform 500");
        assert!(format!("{err:?}").contains("500"), "{err:?}");
        assert_eq!(
            registry.snapshot().by_slug["zammam"].features.as_deref(),
            Some(&["storefront".to_string()][..])
        );
    }
}
