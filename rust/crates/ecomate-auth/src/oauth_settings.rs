//! Platform-stored social OAuth credentials (Node
//! `oauth-settings-loader.ts` + `oauth-settings-refresher.ts`).
//!
//! Node resolves OAuth settings at boot with bounded retry and a
//! background refresher that rebuilds the Better Auth instance
//! when platform-stored credentials change; env wins per
//! provider, stored `enabled:false` disables even with env
//! (AUTH-DESIGN §1). Rust equivalent: atomic swap of the
//! provider config in `AuthState` (RwLock), no restart needed.
//!
//! Source: `GET {AUTH_PLATFORM_API_URL}/internal/settings/oauth`
//! with `x-platform-service-token: INTERNAL_SERVICE_SECRET`
//! (same internal convention as the tenant registry + mail/SMS
//! relays). Shape: `{google:{enabled,clientId,clientSecret},
//! github:{…}, facebook:{…}}` (platform internal handlers_a
//! `oauth_settings`). Secrets are never logged.

use std::sync::{Arc, RwLock};
use std::time::Duration;

use serde_json::Value;

use crate::config::{AuthConfig, ProviderCreds, SocialProviders};

/// Refresh interval env (Node `AUTH_OAUTH_SETTINGS_REFRESH_MS`).
pub const REFRESH_ENV: &str = "AUTH_OAUTH_SETTINGS_REFRESH_MS";
/// Default refresh interval (60 s, registry cadence).
pub const DEFAULT_REFRESH_MS: u64 = 60_000;
/// Boot fetch attempts (Node bounded retry, default 5).
pub const BOOT_ATTEMPTS: u32 = 5;
/// Boot retry base delay (Node 500 ms base, linear backoff).
pub const BOOT_RETRY_BASE_MS: u64 = 500;

/// Stored provider section from the platform response.
#[derive(Clone, Default)]
struct StoredProvider {
    enabled: bool,
    creds: ProviderCreds,
}

fn stored_provider(root: &Value, name: &str) -> StoredProvider {
    let section = root.get(name);
    let text = |field: &str| {
        section
            .and_then(|s| s.get(field))
            .and_then(Value::as_str)
            .unwrap_or_default()
            .trim()
            .to_string()
    };
    StoredProvider {
        enabled: section
            .and_then(|s| s.get("enabled"))
            .and_then(Value::as_bool)
            .unwrap_or(false),
        creds: ProviderCreds {
            client_id: text("clientId"),
            client_secret: text("clientSecret"),
        },
    }
}

/// Merge one provider (Node loader order): stored
/// `enabled:false` disables even with env; otherwise env wins
/// when complete; otherwise stored creds when enabled.
fn merge_provider(env: &ProviderCreds, stored: &StoredProvider) -> ProviderCreds {
    if !stored.enabled {
        // Explicit stored disable (creds on file, toggled off)
        // beats env. An absent stored row shapes to
        // enabled:false with empty creds — that is "not stored",
        // not a disable, so env still applies.
        if stored.creds.client_id.is_empty() && stored.creds.client_secret.is_empty() {
            return env.clone();
        }
        return ProviderCreds::default();
    }
    if env.enabled() {
        return env.clone();
    }
    stored.creds.clone()
}

/// Merge the platform response over env config. Pure; tested.
pub fn merge_social(env: &SocialProviders, root: &Value) -> SocialProviders {
    SocialProviders {
        google: merge_provider(&env.google, &stored_provider(root, "google")),
        github: merge_provider(&env.github, &stored_provider(root, "github")),
        facebook: merge_provider(&env.facebook, &stored_provider(root, "facebook")),
    }
}

/// Provider names currently usable (for boot/refresh logging;
/// names only, never credential material).
pub fn enabled_names(social: &SocialProviders) -> Vec<&'static str> {
    let mut names = Vec::new();
    if social.google.enabled() {
        names.push("google");
    }
    if social.github.enabled() {
        names.push("github");
    }
    if social.facebook.enabled() {
        names.push("facebook");
    }
    names
}

/// Fetch stored OAuth settings once. Err carries status/cause
/// only — never the response body (it contains secrets).
pub async fn fetch_social(
    client: &reqwest::Client,
    config: &AuthConfig,
) -> Result<SocialProviders, String> {
    let base = config.platform_api_url.trim().trim_end_matches('/');
    if base.is_empty() {
        return Err("AUTH_PLATFORM_API_URL/PLATFORM_API_URL empty".to_string());
    }
    // Base convention includes `/api`; tolerate a bare host the
    // same way the worker relay does (append `/api`).
    let base = if base.ends_with("/api") {
        base.to_string()
    } else {
        format!("{base}/api")
    };
    let resp = client
        .get(format!("{base}/internal/settings/oauth"))
        .header("x-platform-service-token", &config.internal_secret)
        .timeout(Duration::from_secs(10))
        .send()
        .await
        .map_err(|e| {
            if e.is_timeout() {
                "oauth settings fetch timed out".to_string()
            } else {
                "oauth settings fetch failed".to_string()
            }
        })?;
    let status = resp.status();
    if !status.is_success() {
        return Err(format!(
            "oauth settings fetch failed (HTTP {})",
            status.as_u16()
        ));
    }
    let root: Value = resp
        .json()
        .await
        .map_err(|_| "oauth settings response was not JSON".to_string())?;
    Ok(merge_social(&config.social, &root))
}

/// Boot resolution (Node bounded retry) + background refresher.
/// `social` is the live config cell in `AuthState`; a failed
/// fetch keeps the previous (env) config and logs loud — a
/// provider silently disabled by missing creds must be visible
/// in logs, never silent (2026-12-23/24 Google login failure).
pub async fn load_and_refresh(config: Arc<AuthConfig>, social: Arc<RwLock<SocialProviders>>) {
    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(10))
        .build()
        .unwrap_or_else(|_| reqwest::Client::new());
    let mut loaded = false;
    for attempt in 1..=BOOT_ATTEMPTS {
        match fetch_social(&client, &config).await {
            Ok(merged) => {
                apply(&social, merged, "boot");
                loaded = true;
                break;
            }
            Err(e) => {
                tracing::warn!(
                    attempt,
                    error = %e,
                    "auth.oauth_settings.fetch_failed"
                );
                if attempt < BOOT_ATTEMPTS {
                    tokio::time::sleep(Duration::from_millis(
                        BOOT_RETRY_BASE_MS * u64::from(attempt),
                    ))
                    .await;
                }
            }
        }
    }
    if !loaded {
        let current = social.read().map(|g| enabled_names(&g)).unwrap_or_default();
        tracing::error!(
            enabled_providers = ?current,
            "auth.oauth_settings.unavailable: platform OAuth settings could not be loaded; social login uses env credentials only (empty env = provider disabled)"
        );
    }
    let refresh_ms = std::env::var(REFRESH_ENV)
        .ok()
        .and_then(|v| v.trim().parse::<u64>().ok())
        .filter(|v| *v >= 5_000)
        .unwrap_or(DEFAULT_REFRESH_MS);
    let mut ticker = tokio::time::interval(Duration::from_millis(refresh_ms));
    ticker.tick().await; // boot load above is the first tick
    loop {
        ticker.tick().await;
        match fetch_social(&client, &config).await {
            Ok(merged) => apply(&social, merged, "refresh"),
            Err(e) => {
                tracing::warn!(error = %e, "auth.oauth_settings.fetch_failed");
            }
        }
    }
}

fn apply(social: &RwLock<SocialProviders>, merged: SocialProviders, source: &str) {
    let names = enabled_names(&merged);
    if let Ok(mut guard) = social.write() {
        *guard = merged;
    }
    tracing::info!(
        source,
        enabled_providers = ?names,
        "auth.oauth_settings.loaded"
    );
    if names.is_empty() {
        tracing::warn!(
            "auth.oauth_settings.none_enabled: no social provider configured (env empty and platform settings disabled/absent); social login will answer PROVIDER_NOT_FOUND"
        );
    }
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]
mod tests {
    use super::*;
    use serde_json::json;

    fn env_google() -> SocialProviders {
        SocialProviders {
            google: ProviderCreds {
                client_id: "env-id".into(),
                client_secret: "env-secret".into(),
            },
            ..Default::default()
        }
    }

    #[test]
    fn stored_creds_used_when_env_empty() {
        let root = json!({"google": {"enabled": true, "clientId": "stored-id", "clientSecret": "stored-secret"}});
        let merged = merge_social(&SocialProviders::default(), &root);
        assert!(merged.google.enabled());
        assert_eq!(merged.google.client_id, "stored-id");
    }

    #[test]
    fn env_wins_over_stored() {
        let root = json!({"google": {"enabled": true, "clientId": "stored-id", "clientSecret": "stored-secret"}});
        let merged = merge_social(&env_google(), &root);
        assert_eq!(merged.google.client_id, "env-id");
    }

    #[test]
    fn stored_disabled_beats_env() {
        let root = json!({"google": {"enabled": false, "clientId": "stored-id", "clientSecret": "stored-secret"}});
        let merged = merge_social(&env_google(), &root);
        assert!(!merged.google.enabled());
    }

    #[test]
    fn missing_sections_keep_env() {
        // Absent stored row != explicit disable.
        let merged = merge_social(&env_google(), &json!({}));
        assert!(merged.google.enabled());
        let merged = merge_social(&SocialProviders::default(), &json!({}));
        assert!(enabled_names(&merged).is_empty());
    }

    #[test]
    fn null_fields_are_empty_not_panic() {
        let root = json!({"google": {"enabled": true, "clientId": null, "clientSecret": null}});
        let merged = merge_social(&SocialProviders::default(), &root);
        assert!(!merged.google.enabled());
    }
}
