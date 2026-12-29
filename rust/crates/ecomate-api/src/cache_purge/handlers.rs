//! Cache-purge handlers (Node cache-purge.service.ts purgeAll).
//! Layers attempted independently, each reported honestly:
//! backendCache / cloudflare / storefront / versionBump (last,
//! always). Credentials come from server env only and are never
//! logged or interpolated into detail strings.
use super::dto::*;
use super::repo;
use crate::tenant_middleware::TenantContext;
use axum::Json;
use axum::extract::{Extension, State};
use ecomate_core::error::HttpError;
use ecomate_db::{AccessMode, DbPool, TxOptions, with_tenant};
use serde_json::{Value, json};
use std::sync::Arc;
use std::time::Duration;
use uuid::Uuid;

#[derive(Clone)]
pub struct CachePurgeState {
    pub db: Arc<DbPool>,
}

fn tenant(ctx: &Option<Extension<TenantContext>>) -> Result<Uuid, ApiError> {
    ctx.as_ref()
        .and_then(|Extension(c)| c.tenant_id.parse().ok())
        .ok_or_else(|| ApiError(HttpError::forbidden("Tenant context required")))
}

fn env(name: &str) -> Option<String> {
    std::env::var(name).ok().filter(|v| !v.is_empty())
}

fn layer(status: &str, detail: String) -> Value {
    json!({"status": status, "detail": detail})
}

/// Node getCacheVersion: SystemSetting `cache_version` or null.
/// Public route, but the value is tenant-scoped (host-resolved
/// tenant context upstream; Node throws without one in prod).
pub async fn get_cache_version(
    State(s): State<CachePurgeState>,
    ctx: Option<Extension<TenantContext>>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    let version = with_tenant(
        &s.db,
        t,
        TxOptions {
            access_mode: AccessMode::ReadOnly,
            ..Default::default()
        },
        |conn| Box::pin(async move { repo::setting_value(conn, t, "cache_version").await }),
    )
    .await?;
    Ok(Json(json!({ "version": version })))
}

/// Node purgeBackendCache. The Rust service has no in-memory
/// response-cache tier (ecomate-cache is Redis-only, versioned
/// keys), so with no shared Redis configured there is genuinely
/// nothing to clear. With Redis configured, Node clearAll deletes
/// shared keys except protected ones (BullMQ jobs, rate-limit
/// counters); the protected rate-limit key prefix is not in lane
/// evidence, so a scan-delete here could reset counters or drop
/// queue state — reported failed, never a fake purge.
fn purge_backend_cache() -> Value {
    if env("REDIS_URL").is_none() && env("REDIS_HOST").is_none() {
        return layer(
            "purged",
            "Cleared 0 in-memory entries. No shared cache (Redis) is \
             configured, so there was nothing else to clear."
                .into(),
        );
    }
    layer(
        "failed",
        "Shared cache (Redis) is configured, but the protected-key \
         clear (job queues and rate-limit counters kept) is not \
         wired in the Rust service, so its entries were NOT cleared."
            .into(),
    )
}

/// Node purgeCloudflare: purge_everything per configured zone,
/// every zone attempted, failures named by zone id.
async fn purge_cloudflare(client: &reqwest::Client) -> Value {
    let token = env("CLOUDFLARE_API_TOKEN");
    let zone_ids: Vec<String> = env("CLOUDFLARE_ZONE_ID")
        .unwrap_or_default()
        .split(',')
        .map(|z| z.trim().to_string())
        .filter(|z| !z.is_empty())
        .collect();
    let Some(token) = token.filter(|_| !zone_ids.is_empty()) else {
        return layer(
            "not_configured",
            "Cloudflare is not configured for this tenant — set \
             CLOUDFLARE_API_TOKEN and CLOUDFLARE_ZONE_ID. \
             The Cloudflare edge cache was NOT purged."
                .into(),
        );
    };
    let mut failures: Vec<String> = Vec::new();
    let mut purged = 0usize;
    for zone_id in &zone_ids {
        let url = format!(
            "https://api.cloudflare.com/client/v4/zones/{}/purge_cache",
            percent_encode(zone_id)
        );
        let res = client
            .post(&url)
            .bearer_auth(&token)
            .json(&json!({"purge_everything": true}))
            .send()
            .await;
        match res {
            Ok(r) => {
                let status = r.status();
                let body: Value = r.json().await.unwrap_or(Value::Null);
                if !status.is_success() || body.get("success") == Some(&Value::Bool(false)) {
                    let message = body
                        .get("errors")
                        .and_then(|e| e.get(0))
                        .and_then(|e| e.get("message"))
                        .and_then(|m| m.as_str())
                        .map(str::to_string)
                        .unwrap_or_else(|| format!("Cloudflare returned HTTP {}", status.as_u16()));
                    failures.push(format!("{zone_id}: {message}"));
                } else {
                    purged += 1;
                }
            }
            Err(e) => failures.push(format!("{zone_id}: {}", safe_reqwest_error(&e))),
        }
    }
    if failures.is_empty() {
        layer(
            "purged",
            format!(
                "Purged everything in {} Cloudflare zone{}.",
                zone_ids.len(),
                if zone_ids.len() == 1 { "" } else { "s" }
            ),
        )
    } else {
        layer(
            "failed",
            format!(
                "Cloudflare purge failed for {} of {} zone{}{}: {}",
                failures.len(),
                zone_ids.len(),
                if zone_ids.len() == 1 { "" } else { "s" },
                if purged > 0 {
                    format!(" ({purged} purged)")
                } else {
                    String::new()
                },
                failures.join("; ")
            ),
        )
    }
}

/// Error text without the request URL (Node safeMessage; a URL
/// here could carry the revalidation query, never credentials,
/// but keep details credential/URL-free regardless).
fn safe_reqwest_error(e: &reqwest::Error) -> String {
    if e.is_timeout() {
        "request timed out".into()
    } else if e.is_connect() {
        "connection failed".into()
    } else if let Some(status) = e.status() {
        format!("HTTP {}", status.as_u16())
    } else {
        "request failed".into()
    }
}

fn percent_encode(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    for b in s.bytes() {
        if b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.' | b'~') {
            out.push(b as char);
        } else {
            out.push_str(&format!("%{b:02X}"));
        }
    }
    out
}

/// Node isTrustedRevalidateBase (2026-12-09 audit): the shared
/// secret is only sent to the operator-configured internal URL,
/// this tenant's canonical host, or an operator env host, over
/// https (http loopback only outside production).
fn is_trusted_revalidate_base(
    base: &str,
    internal_url_configured: bool,
    canonical_host: Option<&str>,
    env_hosts: &[Option<String>],
    production: bool,
) -> bool {
    if internal_url_configured {
        return true;
    }
    let Ok(parsed) = reqwest::Url::parse(base) else {
        return false;
    };
    if !parsed.username().is_empty() || parsed.password().is_some() {
        return false;
    }
    let Some(host) = parsed.host_str().map(|h| h.to_lowercase()) else {
        return false;
    };
    if parsed.scheme() == "http" {
        return !production && matches!(host.as_str(), "localhost" | "127.0.0.1" | "::1");
    }
    if parsed.scheme() != "https" {
        return false;
    }
    let mut trusted: Vec<String> = Vec::new();
    if let Some(h) = canonical_host {
        trusted.push(h.to_lowercase());
    }
    for h in env_hosts.iter().flatten() {
        match reqwest::Url::parse(h) {
            Ok(u) => {
                if let Some(host) = u.host_str() {
                    trusted.push(host.to_lowercase());
                }
            }
            Err(_) => trusted.push(h.trim().to_lowercase()),
        }
    }
    trusted.contains(&host)
}

/// Node revalidateStorefront: POST /api/revalidate?tags=
/// products,config&tenantId= with x-revalidation-secret.
async fn revalidate_storefront(
    client: &reqwest::Client,
    storefront_url: &str,
    tenant_id: Uuid,
    canonical_host: Option<&str>,
    website: Option<(&str, Option<&str>, Option<&str>)>,
) -> Value {
    let Some(secret) = env("REVALIDATION_SECRET") else {
        return layer(
            "not_configured",
            "EcoMate Website revalidation is not configured — set \
             REVALIDATION_SECRET (same value on the backend and the \
             EcoMate Website). The EcoMate Website page cache was NOT revalidated."
                .into(),
        );
    };
    let internal_url = env("STOREFRONT_INTERNAL_URL")
        .map(|v| v.trim().to_string())
        .filter(|v| !v.is_empty());
    let base = internal_url
        .clone()
        .unwrap_or_else(|| storefront_url.to_string());
    let base = base.trim_end_matches('/');
    let env_hosts: Vec<Option<String>> = Vec::new();
    if !is_trusted_revalidate_base(
        base,
        internal_url.is_some(),
        canonical_host,
        &env_hosts,
        env("NODE_ENV").as_deref() == Some("production"),
    ) {
        return layer(
            "failed",
            "EcoMate Website revalidation was NOT sent: the configured \
             EcoMate Website URL is not this tenant's canonical host (the \
             revalidation secret is never sent to an unverified host)."
                .into(),
        );
    }
    let mut url = format!(
        "{base}/api/revalidate?tags=products,config&tenantId={}",
        percent_encode(&tenant_id.to_string())
    );
    if let Some((website_id, template_id, template_version)) = website {
        url.push_str(&format!("&websiteId={}", percent_encode(website_id)));
        if let Some(v) = template_id {
            url.push_str(&format!("&templateId={}", percent_encode(v)));
        }
        if let Some(v) = template_version {
            url.push_str(&format!("&templateVersion={}", percent_encode(v)));
        }
    }
    match client
        .post(&url)
        .header("x-revalidation-secret", secret)
        .send()
        .await
    {
        Ok(r) if r.status().is_success() => layer(
            "purged",
            "Asked the EcoMate Website to revalidate the products and config caches.".into(),
        ),
        Ok(r) => {
            let status = r.status().as_u16();
            let text = r.text().await.unwrap_or_default();
            let suffix = if text.is_empty() {
                ".".to_string()
            } else {
                format!(": {}", text.chars().take(200).collect::<String>())
            };
            layer(
                "failed",
                format!("EcoMate Website revalidation failed (HTTP {status}){suffix}"),
            )
        }
        Err(e) => layer(
            "failed",
            format!(
                "EcoMate Website revalidation failed: {}",
                safe_reqwest_error(&e)
            ),
        ),
    }
}

/// Node resolveStorefrontUrl: stored `storefront_url` setting,
/// then STOREFRONT_URL, then https://CLIENT_DOMAIN, then local.
/// A failed settings read falls back to env (never aborts purge).
async fn resolve_storefront_url(
    s: &CachePurgeState,
    t: Uuid,
    website_origin: Option<String>,
    is_default_website: bool,
) -> String {
    let stored = with_tenant(
        &s.db,
        t,
        TxOptions {
            access_mode: AccessMode::ReadOnly,
            ..Default::default()
        },
        |conn| Box::pin(async move { repo::setting_value(conn, t, "storefront_url").await }),
    )
    .await
    .ok()
    .flatten();
    if let Some(origin) = website_origin {
        return origin;
    }
    if is_default_website && let Some(stored) = stored.filter(|v| !v.is_empty()) {
        return stored;
    }
    if env("NODE_ENV").as_deref() == Some("production") {
        String::new()
    } else {
        "http://localhost:3000".into()
    }
}

/// Node purgeAll: each layer independent; version bump last and
/// always; a bump failure is a failed layer (never a 500) and the
/// returned version is the last-known stored value.
pub async fn purge_all(
    State(s): State<CachePurgeState>,
    ctx: Option<Extension<TenantContext>>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    let canonical_host = ctx.as_ref().and_then(|Extension(c)| {
        c.website_canonical_host
            .clone()
            .or_else(|| c.canonical_host.clone())
    });
    let website_origin = ecomate_domain::tenancy::website_origin(canonical_host.as_deref());
    // Legacy tenant with no website record still purges via
    // the stored storefront_url; a resolved non-default
    // website never does. (is_default_website is real now:
    // false when no website record exists.)
    let is_default_website = ctx
        .as_ref()
        .is_none_or(|Extension(c)| c.is_default_website || c.website_id.is_none());
    let website_identity = ctx.as_ref().and_then(|Extension(c)| {
        c.website_id.as_deref().map(|id| {
            (
                id.to_string(),
                c.template_id.clone(),
                c.template_version.clone(),
            )
        })
    });
    let purged_at = {
        let now = time::OffsetDateTime::now_utc();
        format!(
            "{:04}-{:02}-{:02}T{:02}:{:02}:{:02}.{:03}Z",
            now.year(),
            now.month() as u8,
            now.day(),
            now.hour(),
            now.minute(),
            now.second(),
            now.millisecond()
        )
    };
    let storefront_url = resolve_storefront_url(&s, t, website_origin, is_default_website).await;
    // Node FETCH_TIMEOUT_MS = 10_000 per layer call.
    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(10))
        .build()
        .unwrap_or_else(|_| reqwest::Client::new());

    let backend_cache = purge_backend_cache();
    let cloudflare = purge_cloudflare(&client).await;
    let storefront = revalidate_storefront(
        &client,
        &storefront_url,
        t,
        canonical_host.as_deref(),
        website_identity
            .as_ref()
            .map(|(id, tpl, ver)| (id.as_str(), tpl.as_deref(), ver.as_deref())),
    )
    .await;

    let bump = with_tenant(&s.db, t, TxOptions::default(), |conn| {
        Box::pin(async move { repo::bump_cache_version(conn, t).await })
    })
    .await;
    let (version, version_bump) = match bump {
        Ok(next) => (
            next.clone(),
            layer(
                "purged",
                format!(
                    "Cache version is now {next}. Devices running the latest \
                     admin bundle will reload on their next visit."
                ),
            ),
        ),
        Err(e) => {
            let stored = with_tenant(
                &s.db,
                t,
                TxOptions {
                    access_mode: AccessMode::ReadOnly,
                    ..Default::default()
                },
                |conn| Box::pin(async move { repo::setting_value(conn, t, "cache_version").await }),
            )
            .await
            .ok()
            .flatten()
            .unwrap_or_default();
            let message = e.0.message.as_str().unwrap_or("database error").to_string();
            (
                stored,
                layer(
                    "failed",
                    format!(
                        "Could not bump the cache version: {message}. Devices \
                         running the latest admin bundle will NOT reload on \
                         their next visit until a purge succeeds."
                    ),
                ),
            )
        }
    };
    tracing::info!(
        backend = backend_cache["status"].as_str().unwrap_or(""),
        cloudflare = cloudflare["status"].as_str().unwrap_or(""),
        storefront = storefront["status"].as_str().unwrap_or(""),
        version = %version,
        "cache purge"
    );
    Ok(Json(json!({
        "purgedAt": purged_at,
        "version": version,
        "storefrontUrl": storefront_url,
        "layers": {
            "backendCache": backend_cache,
            "cloudflare": cloudflare,
            "storefront": storefront,
            "versionBump": version_bump,
        },
    })))
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]
mod tests {
    use super::*;

    #[test]
    fn trusted_base_rules() {
        // Internal URL always trusted (operator config).
        assert!(is_trusted_revalidate_base(
            "http://storefront:3000",
            true,
            None,
            &[],
            true
        ));
        // Canonical host over https only.
        assert!(is_trusted_revalidate_base(
            "https://shop.example.com",
            false,
            Some("shop.example.com"),
            &[],
            true
        ));
        assert!(!is_trusted_revalidate_base(
            "https://evil.example.com",
            false,
            Some("shop.example.com"),
            &[],
            true
        ));
        assert!(!is_trusted_revalidate_base(
            "http://shop.example.com",
            false,
            Some("shop.example.com"),
            &[],
            true
        ));
        // Credentials in URL rejected; loopback http dev-only.
        assert!(!is_trusted_revalidate_base(
            "https://user:pass@shop.example.com",
            false,
            Some("shop.example.com"),
            &[],
            true
        ));
        assert!(is_trusted_revalidate_base(
            "http://localhost:3000",
            false,
            None,
            &[],
            false
        ));
        assert!(!is_trusted_revalidate_base(
            "http://localhost:3000",
            false,
            None,
            &[],
            true
        ));
        // Env host (full URL or bare domain) trusted.
        assert!(is_trusted_revalidate_base(
            "https://store.example.com",
            false,
            None,
            &[Some("https://store.example.com".into())],
            true
        ));
        assert!(!is_trusted_revalidate_base(
            "not a url",
            false,
            None,
            &[],
            true
        ));
    }

    #[test]
    fn percent_encoding() {
        assert_eq!(percent_encode("a b/c"), "a%20b%2Fc");
        assert_eq!(percent_encode("zone-1_2.3~"), "zone-1_2.3~");
    }
}
