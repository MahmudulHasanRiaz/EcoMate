//! POST /internal/impersonation/issue — mint the one-time
//! impersonation handoff that GET /impersonation/consume
//! (`handoff::impersonation_consume`) redeems.
//!
//! Caller contract (ecomate-platform `tenants::external::
//! issue_impersonation`, Node `CentralAuthClient.
//! issueImpersonation` parity): service token in
//! `x-platform-service-token` (checked by the HTTP handler, same
//! as every other internal route), the operator's own session
//! cookie/host/origin forwarded verbatim, body
//! `{organizationId}`. Success is 200 `{url, expiresAt,
//! expiresInSeconds}`; the URL carries the raw token exactly
//! once and is never logged.
//!
//! The handoff row is exactly what consume claims: SHA-256 of a
//! 32-byte hex token at rest, target = the organization's owner
//! member, admin = the forwarded operator session (its token
//! stored symmetric-encrypted for stop-impersonating), expiry =
//! `IMPERSONATION_TTL_SECONDS` (clamped 60–900 in config).
//! Consume's atomic `usedAt IS NULL AND expiresAt > now` claim
//! is the single-use/expiry enforcement; [`claimable`] mirrors
//! that predicate for tests.
//!
//! Authorization is defense-in-depth: platform already requires
//! SUPERADMIN/SUPPORT before forwarding, and issue re-checks the
//! forwarded session here — platformRole SUPERADMIN/SUPPORT or
//! the BA `operator` role (`user:impersonate`) — so a leaked
//! service token alone, or any tenant session, mints nothing.
//! An impersonation session can never mint another handoff
//! (no chaining).
//!
//! Admin-owned tenants (owner holds a BA admin role, e.g. the
//! platform admin's own Demo tenant) are SUPERADMIN-only:
//! SUPPORT and BA-operator-only sessions stay refused with
//! `YOU_CANNOT_IMPERSONATE_ADMINS`. A SUPERADMIN issue is the
//! same one-time handoff (TTL capped at 15 minutes in config),
//! and platform records the `tenants.impersonate` audit event
//! while this service logs `auth.impersonation.issued` with
//! `target_admin` so the escalation is always traceable.

use std::collections::BTreeMap;

use axum::http::StatusCode;
use serde_json::{Value, json};
use time::{Duration, OffsetDateTime};

use crate::admin::has_permission;
use crate::errors::{AuthError, AuthResult};
use crate::formats::{generate_handoff_code, hash_handoff_code, symmetric_encrypt};
use crate::model::iso_ms;
use crate::origin::normalize_host;
use crate::repo;
use crate::service::{AuthState, require_session};

/// Platform roles allowed to impersonate (platform SUPPORT_WRITE).
pub const IMPERSONATION_PLATFORM_ROLES: [&str; 2] = ["SUPERADMIN", "SUPPORT"];

/// Pure operator authorization: platformRole SUPERADMIN/SUPPORT,
/// or BA role granting `user:impersonate` (the `operator` role).
pub fn operator_can_impersonate(platform_role: Option<&str>, role: Option<&str>) -> bool {
    if platform_role.is_some_and(|r| IMPERSONATION_PLATFORM_ROLES.contains(&r)) {
        return true;
    }
    let mut permissions = BTreeMap::new();
    permissions.insert("user".to_string(), vec!["impersonate".to_string()]);
    has_permission(role, &permissions)
}

/// Whether the target holds a BA admin role (`operator`).
pub fn target_is_admin(role: Option<&str>) -> bool {
    role.filter(|r| !r.is_empty())
        .unwrap_or(crate::admin::DEFAULT_ROLE)
        .split(',')
        .any(|r| crate::admin::ADMIN_ROLES.contains(&r.trim()))
}

/// Pure target gate: ordinary owners may be impersonated by any
/// authorized operator; an admin-role owner only by a
/// SUPERADMIN platform operator. SUPPORT and BA-operator-only
/// sessions fail closed, as does any non-exact role spelling.
pub fn can_impersonate_target(
    operator_platform_role: Option<&str>,
    target_role: Option<&str>,
) -> bool {
    !target_is_admin(target_role) || operator_platform_role == Some("SUPERADMIN")
}

/// Handoff expiry instant for an issue at `now`.
pub fn impersonation_expires_at(now: OffsetDateTime, ttl_secs: i64) -> OffsetDateTime {
    now + Duration::seconds(ttl_secs)
}

/// Mirror of consume's atomic claim predicate
/// (`usedAt IS NULL AND expiresAt > now`): single-use and
/// expiry, strict at the expiry instant.
pub fn claimable(
    used_at: Option<OffsetDateTime>,
    expires_at: OffsetDateTime,
    now: OffsetDateTime,
) -> bool {
    used_at.is_none() && expires_at > now
}

fn valid_label(label: &str) -> bool {
    !label.is_empty()
        && label.len() <= 63
        && label
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-')
        && !label.starts_with('-')
        && !label.ends_with('-')
}

fn valid_hostname(host: &str) -> bool {
    !host.is_empty() && host.len() <= 253 && host.split('.').all(valid_label)
}

/// Tenant consume host `<slug>.<primaryBase>` — the strict-slug
/// host consume's host proof accepts. `primary_base` is the
/// registry's live `domains.primaryDomain`, falling back to
/// `AUTH_TENANT_PRIMARY_DOMAIN` (deployment-guide). `None` when
/// either half is missing/invalid: issue must fail closed
/// rather than mint a token for an unprovable host.
pub fn tenant_consume_host(slug: Option<&str>, primary_base: &str) -> Option<String> {
    let slug = slug.map(|s| s.trim().to_lowercase())?;
    if !valid_label(&slug) {
        return None;
    }
    let base = normalize_host(primary_base);
    // A primary domain has at least two labels; this also rejects
    // scheme-prefixed junk (`https://…` normalizes to `https`).
    if !base.contains('.') || !valid_hostname(&base) {
        return None;
    }
    Some(format!("{slug}.{base}"))
}

/// One-time consume URL returned to the operator. Contains the
/// raw token — return it, never log it.
pub fn impersonation_consume_url(host: &str, token: &str) -> String {
    format!("https://{host}/api/better-auth/impersonation/consume?token={token}")
}

fn unavailable(code: &'static str, message: &str) -> AuthError {
    AuthError {
        status: StatusCode::SERVICE_UNAVAILABLE,
        code,
        message: message.into(),
        retry_after: None,
    }
}

/// Issue a handoff for `organization_id` on behalf of the
/// operator session in `cookie_header`. The service-token check
/// is the HTTP handler's job (internal-route pattern); every
/// other gate lives here so it cannot be bypassed by wiring.
pub async fn impersonation_issue(
    state: &AuthState,
    cookie_header: &str,
    organization_id: &str,
) -> AuthResult<Value> {
    let organization_id = organization_id.trim();
    if organization_id.is_empty() {
        return Err(AuthError::bad_request(
            "BAD_REQUEST",
            "organizationId is required",
        ));
    }
    // Operator session: DB-resolved, unexpired, not banned
    // (require_session), never itself an impersonation session.
    let (admin_session, admin) = require_session(state, cookie_header).await?;
    if admin_session.impersonated_by.is_some() {
        return Err(AuthError::forbidden(
            "IMPERSONATION_CHAIN_FORBIDDEN",
            "An impersonation session cannot issue another impersonation",
        ));
    }
    if !operator_can_impersonate(admin.platform_role.as_deref(), admin.role.as_deref()) {
        tracing::warn!(admin = %admin.id, org = %organization_id, "auth.impersonation.issue_denied_role");
        return Err(AuthError::forbidden(
            "YOU_ARE_NOT_ALLOWED_TO_IMPERSONATE_USERS",
            "You are not allowed to impersonate users",
        ));
    }
    let Some(org) = repo::org_by_id(&state.pool, organization_id).await? else {
        tracing::warn!(org = %organization_id, reason = "organization_not_found", "auth.impersonation.issue_denied");
        return Err(AuthError::not_found(
            "ORGANIZATION_NOT_FOUND",
            "Organization not found",
        ));
    };
    // Resolve the consume host before minting anything: with no
    // primary domain (registry + env both unset) the token could
    // never pass consume's host proof.
    let primary_base = state
        .registry
        .primary_base_domain()
        .await
        .unwrap_or_else(|| state.config.tenant_primary_domain.clone());
    let Some(host) = tenant_consume_host(org.slug.as_deref(), &primary_base) else {
        tracing::warn!(org = %organization_id, reason = "tenant_primary_domain_unconfigured", "auth.impersonation.issue_denied");
        return Err(unavailable(
            "tenant_primary_domain_unconfigured",
            "Impersonation is not available right now. Please try again later.",
        ));
    };
    // Target: the organization's owner member (consume re-checks
    // owner membership + ban at redemption).
    let target_unavailable = || {
        AuthError::bad_request(
            "IMPERSONATION_TARGET_UNAVAILABLE",
            "This tenant has no available owner to impersonate",
        )
    };
    let Some(target_id) = repo::owner_member_user_id(&state.pool, organization_id).await? else {
        tracing::warn!(org = %organization_id, reason = "owner_missing", "auth.impersonation.issue_denied");
        return Err(target_unavailable());
    };
    let now = OffsetDateTime::now_utc();
    let Some(target) = repo::user_by_id(&state.pool, &target_id).await? else {
        return Err(target_unavailable());
    };
    if target.is_banned(now) {
        tracing::warn!(org = %organization_id, reason = "owner_banned", "auth.impersonation.issue_denied");
        return Err(target_unavailable());
    }
    let target_admin = target_is_admin(target.role.as_deref());
    if !can_impersonate_target(admin.platform_role.as_deref(), target.role.as_deref()) {
        tracing::warn!(
            admin = %admin.id,
            org = %organization_id,
            target = %target.id,
            operator_platform_role = ?admin.platform_role,
            "auth.impersonation.issue_denied_admin_target"
        );
        return Err(AuthError::forbidden(
            "YOU_CANNOT_IMPERSONATE_ADMINS",
            "You cannot impersonate admins",
        ));
    }
    // Mint: raw token only in the returned URL; SHA-256 at rest;
    // admin session token symmetric-encrypted (consume decrypts
    // with the versioned-secret fallback).
    let token = generate_handoff_code();
    let expires_at = impersonation_expires_at(now, state.config.impersonation_ttl_secs);
    let admin_session_token_enc = symmetric_encrypt(&state.config.secret, &admin_session.token)?;
    let handoff_id = repo::insert_impersonation_handoff(
        &state.pool,
        &hash_handoff_code(&token),
        organization_id,
        &target.id,
        &admin.id,
        &admin_session_token_enc,
        expires_at,
        now,
    )
    .await?;
    // Audit-safe: ids + expiry only, never the token or URL.
    tracing::info!(
        handoff = %handoff_id,
        org = %organization_id,
        admin = %admin.id,
        target = %target.id,
        target_admin,
        operator_platform_role = ?admin.platform_role,
        expires_in_seconds = state.config.impersonation_ttl_secs,
        "auth.impersonation.issued"
    );
    Ok(json!({
        "url": impersonation_consume_url(&host, &token),
        "expiresAt": iso_ms(expires_at),
        "expiresInSeconds": state.config.impersonation_ttl_secs,
    }))
}

#[cfg(test)]
#[allow(clippy::unwrap_used)]
mod tests {
    use super::*;
    use crate::formats::{handoff_code_shape_ok, symmetric_decrypt};

    fn at(secs: i64) -> OffsetDateTime {
        OffsetDateTime::from_unix_timestamp(secs).unwrap()
    }

    #[test]
    fn operator_roles_gate_issue() {
        assert!(operator_can_impersonate(Some("SUPERADMIN"), None));
        assert!(operator_can_impersonate(Some("SUPPORT"), Some("user")));
        // BA operator role holds user:impersonate on its own.
        assert!(operator_can_impersonate(None, Some("operator")));
        assert!(operator_can_impersonate(Some("READONLY"), Some("operator")));
        // Everyone else fails closed.
        assert!(!operator_can_impersonate(Some("BILLING"), None));
        assert!(!operator_can_impersonate(Some("READONLY"), Some("user")));
        assert!(!operator_can_impersonate(None, None));
        assert!(!operator_can_impersonate(None, Some("admin")));
        assert!(!operator_can_impersonate(Some("superadmin"), None));
    }

    #[test]
    fn admin_targets_refused() {
        assert!(target_is_admin(Some("operator")));
        assert!(target_is_admin(Some("user,operator")));
        assert!(!target_is_admin(Some("user")));
        assert!(!target_is_admin(None));
        assert!(!target_is_admin(Some("")));
    }

    #[test]
    fn admin_owner_superadmin_only() {
        // SUPERADMIN may impersonate an admin-owned tenant
        // (Demo owner is the platform admin).
        assert!(can_impersonate_target(Some("SUPERADMIN"), Some("operator")));
        assert!(can_impersonate_target(
            Some("SUPERADMIN"),
            Some("user,operator")
        ));
        // SUPPORT stays blocked for admin owners.
        assert!(!can_impersonate_target(Some("SUPPORT"), Some("operator")));
        // BA-operator-only (no platform role) stays blocked.
        assert!(!can_impersonate_target(None, Some("operator")));
        // Non-exact spellings fail closed.
        assert!(!can_impersonate_target(
            Some("superadmin"),
            Some("operator")
        ));
        assert!(!can_impersonate_target(Some("READONLY"), Some("operator")));
        // Ordinary owners: every authorized operator passes
        // this gate (operator_can_impersonate runs first).
        assert!(can_impersonate_target(Some("SUPERADMIN"), Some("user")));
        assert!(can_impersonate_target(Some("SUPPORT"), Some("user")));
        assert!(can_impersonate_target(None, None));
    }

    #[test]
    fn issued_token_is_single_use_and_expires() {
        // Issue leg (pure): mint, hash at rest, expiry from TTL.
        let token = generate_handoff_code();
        assert!(handoff_code_shape_ok(&token));
        let stored_hash = hash_handoff_code(&token);
        assert_ne!(stored_hash, token);
        assert_eq!(stored_hash, hash_handoff_code(&token));
        let issued_at = at(1_700_000_000);
        let expires_at = impersonation_expires_at(issued_at, 900);
        assert_eq!(expires_at, at(1_700_000_900));

        // Consume leg: first claim inside the window succeeds…
        assert!(claimable(None, expires_at, issued_at));
        assert!(claimable(None, expires_at, at(1_700_000_899)));
        // …the claim stamps usedAt, so a replay never succeeds…
        let used_at = Some(at(1_700_000_100));
        assert!(!claimable(used_at, expires_at, at(1_700_000_101)));
        // …and an unused token dies at (not after) its expiry.
        assert!(!claimable(None, expires_at, expires_at));
        assert!(!claimable(None, expires_at, at(1_700_001_000)));
    }

    #[test]
    fn consume_url_binds_slug_host_and_token() {
        let host = tenant_consume_host(Some("Zammam"), "faah.net").unwrap();
        assert_eq!(host, "zammam.faah.net");
        let token = generate_handoff_code();
        let url = impersonation_consume_url(&host, &token);
        assert_eq!(
            url,
            format!("https://zammam.faah.net/api/better-auth/impersonation/consume?token={token}")
        );
        // Staging primary domain from the registry.
        assert_eq!(
            tenant_consume_host(Some("panjabi-club"), "staging.faah.net").as_deref(),
            Some("panjabi-club.staging.faah.net")
        );
        // Fail closed: no slug / no primary domain / junk.
        assert_eq!(tenant_consume_host(None, "faah.net"), None);
        assert_eq!(tenant_consume_host(Some("zammam"), ""), None);
        assert_eq!(tenant_consume_host(Some("a.b"), "faah.net"), None);
        assert_eq!(tenant_consume_host(Some("-bad"), "faah.net"), None);
        assert_eq!(
            tenant_consume_host(Some("zammam"), "https://faah.net"),
            None
        );
        assert_eq!(
            tenant_consume_host(Some("zammam"), "faah.net:443"),
            Some("zammam.faah.net".into())
        );
    }

    #[test]
    fn admin_session_token_encrypts_for_consume() {
        // Consume decrypts adminSessionTokenEnc with the plain
        // secret fallback; issue must store that exact format.
        let enc = symmetric_encrypt("test-secret", "admin-session-token").unwrap();
        assert_ne!(enc, "admin-session-token");
        assert_eq!(
            symmetric_decrypt("test-secret", &enc).as_deref(),
            Ok("admin-session-token")
        );
        assert!(symmetric_decrypt("other-secret", &enc).is_err());
    }
}
