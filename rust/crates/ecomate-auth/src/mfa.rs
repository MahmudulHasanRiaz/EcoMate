//! MFA policy consumption in auth (the enrolment authority).
//!
//! Chosen tenant-policy mirror (documented decision): tenant-api
//! writes its `SystemSetting mfa_policy` and mirrors it into
//! `organization.metadata.mfaPolicy` here via the service-token
//! `POST /internal/mfa-policy/tenant` endpoint; client org
//! updates strip/preserve that key (http_org), so a tenant admin
//! can never forge the mirror through the BA org API. Auth then
//! resolves every held context locally — platform role from the
//! cached platform policy (refresher below, oauth_settings
//! precedent) plus every org membership's mirrored tenant
//! policy — with no cross-service call on the disable/enable
//! path. A missing mirror means the tenant never wrote a policy
//! (default `optional`); tenant-api re-mirrors on policy GET/PUT
//! so a lost mirror heals.
//!
//! Platform policy cache: defaults (all roles `required`) until
//! the first successful fetch — fail-closed for disable, never
//! blocks enable (required is not disabled). Refresh failures
//! keep last-known-good and log loud.

use std::sync::RwLock;
use std::time::Duration;

use ecomate_core::mfa_policy::{
    MfaPolicy, PLATFORM_ROLES, PlatformMfaPolicy, TENANT_ROLES, TenantMfaPolicy,
    effective_platform_policy, effective_tenant_policy,
};
use serde_json::Value;
use time::OffsetDateTime;

use crate::config::AuthConfig;
use crate::errors::{AuthError, AuthResult};
use crate::model::UserRow;
use crate::repo;
use crate::service::AuthState;

/// Cached platform policy + whether a fetch ever succeeded.
#[derive(Clone, Default)]
pub struct MfaPolicyCache {
    /// Last-known-good policy (defaults before first fetch).
    pub policy: PlatformMfaPolicy,
    /// True after the first successful platform fetch.
    pub loaded: bool,
}

fn platform_base(config: &AuthConfig) -> Option<String> {
    let base = config.platform_api_url.trim().trim_end_matches('/');
    if base.is_empty() {
        return None;
    }
    Some(if base.ends_with("/api") {
        base.to_string()
    } else {
        format!("{base}/api")
    })
}

/// Fetch the platform MFA policy once (service token).
pub async fn fetch_platform_policy(
    client: &reqwest::Client,
    config: &AuthConfig,
) -> Result<PlatformMfaPolicy, String> {
    let base = platform_base(config)
        .ok_or_else(|| "AUTH_PLATFORM_API_URL/PLATFORM_API_URL empty".to_string())?;
    let resp = client
        .get(format!("{base}/internal/settings/mfa-policy"))
        .header("x-platform-service-token", &config.internal_secret)
        .timeout(Duration::from_secs(10))
        .send()
        .await
        .map_err(|e| {
            if e.is_timeout() {
                "mfa policy fetch timed out".to_string()
            } else {
                "mfa policy fetch failed".to_string()
            }
        })?;
    let status = resp.status();
    if !status.is_success() {
        return Err(format!(
            "mfa policy fetch failed (HTTP {})",
            status.as_u16()
        ));
    }
    let root: Value = resp
        .json()
        .await
        .map_err(|_| "mfa policy response was not JSON".to_string())?;
    Ok(PlatformMfaPolicy::from_json(&root))
}

fn apply(cache: &RwLock<MfaPolicyCache>, policy: PlatformMfaPolicy) {
    if let Ok(mut guard) = cache.write() {
        guard.policy = policy;
        guard.loaded = true;
    }
}

/// Boot load (bounded retry) + background refresher, mirroring
/// `oauth_settings::load_and_refresh`. Spawned by the auth bin;
/// `ensure_platform_policy` covers assemblies that do not spawn.
pub async fn load_and_refresh(
    config: std::sync::Arc<AuthConfig>,
    cache: std::sync::Arc<RwLock<MfaPolicyCache>>,
) {
    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(10))
        .build()
        .unwrap_or_else(|_| reqwest::Client::new());
    let mut loaded = false;
    for attempt in 1..=5u32 {
        match fetch_platform_policy(&client, &config).await {
            Ok(policy) => {
                apply(&cache, policy);
                loaded = true;
                tracing::info!("auth.mfa_policy.loaded");
                break;
            }
            Err(e) => {
                tracing::warn!(attempt, error = %e, "auth.mfa_policy.fetch_failed");
                if attempt < 5 {
                    tokio::time::sleep(Duration::from_millis(500 * u64::from(attempt))).await;
                }
            }
        }
    }
    if !loaded {
        tracing::error!(
            "auth.mfa_policy.unavailable: platform MFA policy could not be loaded; defaults in force (platform roles required, tenantForce inherit) until a refresh succeeds"
        );
    }
    let refresh_ms = std::env::var("AUTH_MFA_POLICY_REFRESH_MS")
        .ok()
        .and_then(|v| v.trim().parse::<u64>().ok())
        .filter(|v| *v >= 5_000)
        .unwrap_or(60_000);
    let mut ticker = tokio::time::interval(Duration::from_millis(refresh_ms));
    ticker.tick().await;
    loop {
        ticker.tick().await;
        match fetch_platform_policy(&client, &config).await {
            Ok(policy) => apply(&cache, policy),
            Err(e) => tracing::warn!(error = %e, "auth.mfa_policy.fetch_failed"),
        }
    }
}

/// Current platform policy; one lazy fetch attempt when the
/// refresher has never succeeded (best effort, defaults stay).
pub async fn platform_policy(state: &AuthState) -> PlatformMfaPolicy {
    let (policy, loaded) = state
        .mfa_platform
        .read()
        .map(|g| (g.policy.clone(), g.loaded))
        .unwrap_or_default();
    if loaded {
        return policy;
    }
    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(5))
        .build()
        .unwrap_or_else(|_| reqwest::Client::new());
    match fetch_platform_policy(&client, &state.config).await {
        Ok(fresh) => {
            apply(&state.mfa_platform, fresh.clone());
            fresh
        }
        Err(e) => {
            tracing::warn!(error = %e, "auth.mfa_policy.lazy_fetch_failed");
            policy
        }
    }
}

/// Tenant policy from an org metadata JSON text (mirror shape
/// `{mfaPolicy:{policy:{…},updatedAt}}`); absent/garbled =
/// defaults, never an error on the enrolment path.
pub fn tenant_policy_from_metadata(metadata: Option<&str>) -> TenantMfaPolicy {
    let Some(raw) = metadata else {
        return TenantMfaPolicy::default();
    };
    let Ok(value) = serde_json::from_str::<Value>(raw) else {
        return TenantMfaPolicy::default();
    };
    match value.get("mfaPolicy") {
        Some(mirror) => TenantMfaPolicy::from_json(mirror),
        None => TenantMfaPolicy::default(),
    }
}

/// Every MFA context the user holds, as effective policies:
/// platform role (when a known operator role) + each org
/// membership role (comma multi-roles expand; strictest wins
/// downstream) + a `customer` context for `host_org` when the
/// request surface is a tenant the user is not a member of
/// (customer policy can be `disabled`, never `required`).
pub async fn held_contexts(
    state: &AuthState,
    user: &UserRow,
    host_org: Option<&str>,
) -> AuthResult<Vec<MfaPolicy>> {
    let platform = platform_policy(state).await;
    let mut contexts = Vec::new();
    if let Some(role) = user.platform_role.as_deref()
        && PLATFORM_ROLES.contains(&role)
    {
        contexts.push(effective_platform_policy(
            &platform,
            role,
            state.config.superadmin_mfa_required,
        ));
    }
    let rows: Vec<(String, String, Option<String>)> = sqlx::query_as(
        "SELECT m.\"organizationId\", m.role, o.metadata FROM member m \
         JOIN organization o ON o.id = m.\"organizationId\" \
         WHERE m.\"userId\" = $1",
    )
    .bind(&user.id)
    .fetch_all(&state.pool)
    .await
    .map_err(AuthError::from)?;
    let mut member_orgs = Vec::new();
    for (org_id, role, metadata) in &rows {
        member_orgs.push(org_id.clone());
        let tenant = tenant_policy_from_metadata(metadata.as_deref());
        for part in role.split(',').map(str::trim) {
            if TENANT_ROLES.contains(&part) {
                contexts.push(effective_tenant_policy(&platform, &tenant, part));
            }
        }
    }
    if let Some(org_id) = host_org
        && !member_orgs.iter().any(|o| o == org_id)
        && let Some(org) = repo::org_by_id(&state.pool, org_id).await?
    {
        let tenant = tenant_policy_from_metadata(org.metadata.as_deref());
        contexts.push(effective_tenant_policy(&platform, &tenant, "customer"));
    }
    Ok(contexts)
}

/// Resolve the tenant org for a request host via the registry
/// (customer-context leg); `None` on console/auth hosts.
pub async fn host_org(state: &AuthState, host: Option<&str>) -> Option<String> {
    match host {
        Some(host) => state.registry.tenant_id_for_host(host).await,
        None => None,
    }
}

/// Best-effort MFA notification mail via the auth mailer relay
/// (platform auth-mail kinds `mfa-*`, EN+BN templates there).
/// Returns whether the relay accepted it; failures log loud.
pub async fn notify(state: &AuthState, email: &str, kind: &str) -> bool {
    match state.mailer.send_auth_mail(email, kind, None, None).await {
        Ok(()) => true,
        Err(e) => {
            tracing::warn!(kind, error = %e, "auth.mfa.notify_failed");
            false
        }
    }
}

/// Admin MFA reset (central internal endpoint): delete the
/// twoFactor row, clear `twoFactorEnabled`, revoke every
/// session + trusted-device rows, email the user. Resolves by
/// central id, falling back to email (social-session id drift).
pub async fn reset_mfa(
    state: &AuthState,
    user_id: Option<&str>,
    email: Option<&str>,
) -> AuthResult<Value> {
    let mut user = None;
    if let Some(id) = user_id.filter(|v| !v.is_empty()) {
        user = repo::user_by_id(&state.pool, id).await?;
    }
    if user.is_none()
        && let Some(email) = email.filter(|v| !v.is_empty())
    {
        user = repo::user_by_email(&state.pool, &email.trim().to_lowercase()).await?;
    }
    let user =
        user.ok_or_else(|| AuthError::not_found("USER_NOT_FOUND", "Central auth user not found"))?;
    repo::delete_two_factor(&state.pool, &user.id).await?;
    repo::set_two_factor_enabled(&state.pool, &user.id, false, OffsetDateTime::now_utc()).await?;
    let sessions = repo::delete_user_sessions(&state.pool, &user.id).await?;
    // Trusted-device rows must not resurrect a challenge skip
    // after re-enrolment.
    sqlx::query("DELETE FROM verification WHERE identifier LIKE 'trust-device-%' AND value = $1")
        .bind(&user.id)
        .execute(&state.pool)
        .await
        .map_err(AuthError::from)?;
    let email_sent = notify(state, &user.email, "mfa-reset").await;
    tracing::info!(sessions_revoked = sessions, email_sent, "auth.mfa.reset");
    Ok(serde_json::json!({
        "success": true,
        "userId": user.id,
        "sessionsRevoked": sessions,
        "emailSent": email_sent,
    }))
}

/// Mirror a tenant policy into `organization.metadata.mfaPolicy`
/// (read-modify-write in one tx; other metadata keys preserved).
pub async fn mirror_tenant_policy(
    state: &AuthState,
    organization_id: &str,
    policy: &TenantMfaPolicy,
) -> AuthResult<()> {
    let mut tx = state.pool.begin().await.map_err(AuthError::from)?;
    let row: Option<(Option<String>,)> =
        sqlx::query_as("SELECT metadata FROM organization WHERE id = $1 FOR UPDATE")
            .bind(organization_id)
            .fetch_optional(&mut *tx)
            .await
            .map_err(AuthError::from)?;
    let Some((metadata,)) = row else {
        return Err(AuthError::not_found(
            "ORGANIZATION_NOT_FOUND",
            "Organization not found",
        ));
    };
    let mut root = metadata
        .as_deref()
        .and_then(|raw| serde_json::from_str::<Value>(raw).ok())
        .filter(Value::is_object)
        .unwrap_or_else(|| serde_json::json!({}));
    if let Some(map) = root.as_object_mut() {
        map.insert("mfaPolicy".into(), policy.to_json());
    }
    sqlx::query("UPDATE organization SET metadata = $1 WHERE id = $2")
        .bind(root.to_string())
        .bind(organization_id)
        .execute(&mut *tx)
        .await
        .map_err(AuthError::from)?;
    tx.commit().await.map_err(AuthError::from)?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn metadata_mirror_parse() {
        let raw = r#"{"theme":"dark","mfaPolicy":{"policy":{"owner":"required","employee":"required"},"updatedAt":99}}"#;
        let policy = tenant_policy_from_metadata(Some(raw));
        assert_eq!(policy.for_role("owner"), MfaPolicy::Required);
        // Clamped on read even from a forged mirror.
        assert_eq!(policy.for_role("employee"), MfaPolicy::Optional);
        assert_eq!(policy.updated_at, Some(99));
        assert_eq!(
            tenant_policy_from_metadata(None).for_role("owner"),
            MfaPolicy::Optional
        );
        assert_eq!(
            tenant_policy_from_metadata(Some("not json")).for_role("owner"),
            MfaPolicy::Optional
        );
        assert_eq!(
            tenant_policy_from_metadata(Some(r#"{"theme":"dark"}"#)).for_role("owner"),
            MfaPolicy::Optional
        );
    }

    #[test]
    fn cache_defaults_fail_closed() {
        let cache = MfaPolicyCache::default();
        assert!(!cache.loaded);
        assert_eq!(
            cache.policy.for_platform_role("SUPERADMIN"),
            MfaPolicy::Required
        );
    }
}
