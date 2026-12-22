//! Tenant registry poller (TENANT-RESOLUTION.md §1): tenant-api polls
//! saas-api `GET {PLATFORM_API_URL}/internal/tenants/registry` every
//! `TENANT_REGISTRY_REFRESH_MS` (default 60s) with
//! `x-platform-service-token: INTERNAL_SERVICE_SECRET`. Disabled when
//! either env is missing (Node parity); last-known-good snapshot is
//! kept on any failure. Entitlement fingerprint change publishes
//! Redis `ecomate:registry:changed` for multi-replica fanout.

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
    tokio::spawn(async move {
        let client = reqwest::Client::builder()
            .timeout(Duration::from_secs(10))
            .build()
            .unwrap_or_else(|_| reqwest::Client::new());
        let mut fingerprint: u64 = 0;
        loop {
            match poll_once(&client, &url, &secret).await {
                Ok((records, fp)) => {
                    let count = records.len();
                    registry.replace(RegistrySnapshot::from_records(records, None));
                    if fp != fingerprint {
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
                }
                Err(e) => {
                    // Last-known-good stays in place (Node parity).
                    tracing::warn!(error = %e, "tenant registry poll failed; keeping last-known-good");
                }
            }
            tokio::time::sleep(Duration::from_millis(interval_ms.max(1_000))).await;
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
        // validUntil source field is still unpinned
        // (TENANT-RESOLUTION.md §7); left None, never guessed.
        valid_until_ms: None,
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
            "subscription": {"status": "ACTIVE"},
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
}
