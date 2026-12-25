//! Tenant-side MFA policy consumption: platform policy cache
//! (platformForce + graceDays from saas-api internal endpoint,
//! 60 s TTL, last-known-good on failure, defaults before first
//! fetch) and the required-not-enrolled gate decision used by
//! the guard middleware. Tenant policy itself is read from the
//! tenant DB (`SystemSetting mfa_policy`) via the profile store.

use std::sync::Mutex;
use std::time::{Duration, Instant};

use ecomate_core::mfa_policy::{
    MfaForce, MfaPolicy, PlatformMfaPolicy, TenantMfaPolicy, effective_tenant_policy, gate_blocks,
    tenant_policy_role,
};

use super::resolve::AuthUser;
use super::session::UserRole;

struct Cached {
    policy: PlatformMfaPolicy,
    fetched_at: Instant,
}

static CACHE: Mutex<Option<Cached>> = Mutex::new(None);
const TTL: Duration = Duration::from_secs(60);

/// Platform MFA policy, cached. Fetch failures keep
/// last-known-good (defaults = tenantForce inherit, grace 7)
/// and log — a platform outage must not lock every tenant out,
/// nor silently drop a force that was already known.
pub(crate) async fn platform_mfa_policy() -> PlatformMfaPolicy {
    if let Ok(guard) = CACHE.lock()
        && let Some(cached) = guard.as_ref()
        && cached.fetched_at.elapsed() < TTL
    {
        return cached.policy.clone();
    }
    match fetch_platform_policy().await {
        Ok(policy) => {
            if let Ok(mut guard) = CACHE.lock() {
                *guard = Some(Cached {
                    policy: policy.clone(),
                    fetched_at: Instant::now(),
                });
            }
            policy
        }
        Err(reason) => {
            tracing::warn!(reason, "tenant.mfa_policy.platform_fetch_failed");
            CACHE
                .lock()
                .ok()
                .and_then(|g| g.as_ref().map(|c| c.policy.clone()))
                .unwrap_or_default()
        }
    }
}

async fn fetch_platform_policy() -> Result<PlatformMfaPolicy, String> {
    let base = std::env::var("PLATFORM_API_URL").unwrap_or_default();
    let secret = std::env::var("INTERNAL_SERVICE_SECRET").unwrap_or_default();
    if base.trim().is_empty() || secret.is_empty() {
        return Err("PLATFORM_API_URL / INTERNAL_SERVICE_SECRET missing".into());
    }
    let base = base.trim().trim_end_matches('/');
    let base = if base.ends_with("/api") {
        base.to_string()
    } else {
        format!("{base}/api")
    };
    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(5))
        .build()
        .map_err(|_| "client build failed".to_string())?;
    let resp = client
        .get(format!("{base}/internal/settings/mfa-policy"))
        .header("x-platform-service-token", secret)
        .send()
        .await
        .map_err(|_| "platform request failed".to_string())?;
    if !resp.status().is_success() {
        return Err(format!("platform HTTP {}", resp.status().as_u16()));
    }
    let value: serde_json::Value = resp
        .json()
        .await
        .map_err(|_| "platform response not JSON".to_string())?;
    Ok(PlatformMfaPolicy::from_json(&value))
}

/// Gate allowlist: own profile + the policy itself (owner
/// authority escape hatch). Enrolment lives on the auth service.
pub(crate) fn gate_allows(method: &str, path: &str) -> bool {
    matches!(
        (method, path),
        ("GET", "/api/auth/me")
            | ("PUT", "/api/auth/me")
            | ("GET", "/api/settings/mfa-policy")
            | ("PUT", "/api/settings/mfa-policy")
    )
}

/// Effective policy + governing `updatedAt` for one tenant role:
/// platform force governs with the platform timestamp, tenant
/// policy with its own.
pub(crate) fn effective_with_governing_ts(
    platform: &PlatformMfaPolicy,
    tenant: &TenantMfaPolicy,
    policy_role: &str,
) -> (MfaPolicy, Option<i64>) {
    let effective = effective_tenant_policy(platform, tenant, policy_role);
    let governing = match platform.force_for_tenant_role(policy_role) {
        MfaForce::Forced(_) => platform.updated_at,
        MfaForce::Inherit => tenant.updated_at,
    };
    (effective, governing)
}

/// True when this user must be refused beyond the allowlist:
/// effective `required`, not enrolled, grace expired, not
/// impersonated. Staff/customer can never be required (clamp +
/// force only owner/admin), so this bites owner/admin only.
pub(crate) fn user_gate_blocks(
    platform: &PlatformMfaPolicy,
    tenant: &TenantMfaPolicy,
    user: &AuthUser,
    now_unix: i64,
) -> bool {
    let Some(policy_role) = tenant_policy_role(user.role.as_str()) else {
        return false;
    };
    let (effective, governing) = effective_with_governing_ts(platform, tenant, policy_role);
    let enrolled = user.session.user.two_factor_enabled.unwrap_or(false);
    gate_blocks(
        effective,
        enrolled,
        governing,
        platform.grace_days,
        now_unix,
        user.impersonated,
    )
}

/// Prompt eligibility: tenant owner/admin only.
pub(crate) fn prompt_eligible(role: UserRole) -> bool {
    matches!(role, UserRole::Superadmin | UserRole::Admin)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn allowlist_narrow() {
        assert!(gate_allows("GET", "/api/auth/me"));
        assert!(gate_allows("PUT", "/api/settings/mfa-policy"));
        assert!(!gate_allows("GET", "/api/orders"));
        assert!(!gate_allows("POST", "/api/users"));
        assert!(!gate_allows("DELETE", "/api/auth/me"));
    }

    #[test]
    fn governing_timestamp_follows_force() {
        let mut platform = PlatformMfaPolicy {
            updated_at: Some(100),
            ..Default::default()
        };
        let mut tenant = TenantMfaPolicy {
            updated_at: Some(200),
            ..Default::default()
        };
        tenant.policy[0] = MfaPolicy::Required;
        let (eff, ts) = effective_with_governing_ts(&platform, &tenant, "owner");
        assert_eq!(eff, MfaPolicy::Required);
        assert_eq!(ts, Some(200));
        platform.tenant_force_owner = MfaForce::Forced(MfaPolicy::Required);
        let (eff, ts) = effective_with_governing_ts(&platform, &tenant, "owner");
        assert_eq!(eff, MfaPolicy::Required);
        assert_eq!(ts, Some(100));
    }
}
