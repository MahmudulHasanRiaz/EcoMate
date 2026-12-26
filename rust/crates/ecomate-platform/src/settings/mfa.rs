//! MFA policy settings: `GET/PATCH /api/settings/mfa-policy`
//! (contract: `{platform:{SUPERADMIN,BILLING,SUPPORT,READONLY},
//! tenantForce:{owner,admin},graceDays}`, defaults all platform
//! roles `required`, tenantForce `inherit/inherit`, grace 7) and
//! the service-token `GET /api/internal/settings/mfa-policy`
//! consumed by auth (policy cache refresher) and tenant-api
//! (platformForce + grace). Stored as PlatformSetting key
//! `mfa_policy` (NON_SECRET allowlist). PATCH is SUPERADMIN-only
//! inside the audit-mandatory write tx; roles that become
//! `required` trigger a best-effort notification email to the
//! affected active operators (and, for tenantForce owner, to
//! tenant owner emails) via the platform SMTP transport —
//! failures are logged and counted in the response, never
//! silently swallowed and never roll back the policy write.

use axum::Json;
use axum::extract::{Extension, State};
use axum::http::HeaderMap;
use ecomate_core::mfa_policy::{
    MfaForce, MfaPolicy, PLATFORM_ROLES, PlatformMfaPolicy, effective_platform_policy,
    superadmin_env_required,
};
use serde_json::{Value, json};

use super::dto::bad;
use super::value::{env_of, smtp_effective};
use super::{mail, repo, value};
use crate::error::{ApiError, HandlerResult};
use crate::operator::{OperatorContext, SUPERADMIN_ONLY, require_read, require_roles};
use crate::state::PlatformState;

type Ctx = Option<Extension<OperatorContext>>;

/// Load the stored policy (defaults when never written).
pub(crate) async fn load_policy(
    state: &PlatformState,
    op: &OperatorContext,
) -> Result<PlatformMfaPolicy, ApiError> {
    let raw = state
        .read(op, "settings.mfa-policy.read", |conn| {
            Box::pin(async move { repo::setting_value(conn, "mfa_policy").await })
        })
        .await?;
    Ok(PlatformMfaPolicy::from_json(&raw))
}

/// System-identity load for the internal endpoint / seam gate.
pub async fn load_policy_system(state: &PlatformState) -> Result<PlatformMfaPolicy, ApiError> {
    let raw = state
        .system_read("settings.mfa-policy.read", |conn| {
            Box::pin(async move { repo::setting_value(conn, "mfa_policy").await })
        })
        .await?;
    Ok(PlatformMfaPolicy::from_json(&raw))
}

/// GET /api/settings/mfa-policy (READ_ROLES, settings-read parity).
pub async fn get_mfa_policy(State(state): State<PlatformState>, ctx: Ctx) -> HandlerResult {
    let op = require_read(&ctx)?;
    let policy = load_policy(&state, &op).await?;
    Ok(Json(policy.to_json()))
}

/// Roles whose effective requirement newly turns `required`
/// (platform roles + tenantForce owner/admin transitions).
fn newly_required(
    before: &PlatformMfaPolicy,
    after: &PlatformMfaPolicy,
    env_required: bool,
) -> (Vec<&'static str>, bool, bool) {
    let mut roles = Vec::new();
    for role in PLATFORM_ROLES {
        let was = effective_platform_policy(before, role, env_required);
        let now = effective_platform_policy(after, role, env_required);
        if was != MfaPolicy::Required && now == MfaPolicy::Required {
            roles.push(role);
        }
    }
    let force_required = |f: MfaForce| f == MfaForce::Forced(MfaPolicy::Required);
    (
        roles,
        !force_required(before.tenant_force_owner) && force_required(after.tenant_force_owner),
        !force_required(before.tenant_force_admin) && force_required(after.tenant_force_admin),
    )
}

/// PATCH /api/settings/mfa-policy (SUPERADMIN only, audited).
/// Partial sections merge; unknown keys/values reject. The
/// response is the contract shape plus `notified:{attempted,
/// sent,failed}` for the policy-required emails.
pub async fn patch_mfa_policy(
    State(state): State<PlatformState>,
    ctx: Ctx,
    Json(body): Json<Value>,
) -> HandlerResult {
    let op = require_roles(&ctx, &SUPERADMIN_ONLY)?;
    if op.impersonated {
        return Err(ApiError(ecomate_core::error::HttpError::forbidden(
            "MFA policy cannot be changed during an impersonated session",
        )));
    }
    let now = time::OffsetDateTime::now_utc().unix_timestamp();
    let (before, after) = state
        .write(&op, "settings.mfa-policy.update", |conn| {
            Box::pin(async move {
                let raw = repo::setting_value(conn, "mfa_policy").await?;
                let before = PlatformMfaPolicy::from_json(&raw);
                let mut after = before.merge_patch(&body).map_err(bad)?;
                after.updated_at = Some(now);
                repo::upsert(conn, "mfa_policy", &after.to_json()).await?;
                Ok::<_, ApiError>((before, after))
            })
        })
        .await?;

    // Best-effort notification mail, after the audited write.
    let env_required = superadmin_env_required(
        std::env::var("AUTH_SUPERADMIN_MFA_REQUIRED")
            .ok()
            .as_deref(),
    );
    let (roles, owner_force, admin_force) = newly_required(&before, &after, env_required);
    let mut notified = json!({ "attempted": 0, "sent": 0, "failed": 0 });
    if !roles.is_empty() || owner_force || admin_force {
        notified = notify_required(&state, &op, &roles, owner_force, after.grace_days).await;
        if admin_force {
            // No tenant-admin email directory exists in the
            // platform DB; tenant-api notifies on its own policy
            // writes and the prompt/gate surface the requirement.
            tracing::warn!(
                "settings.mfa_policy.tenant_admin_force_required: no platform-side admin email directory; notification relies on tenant prompt/gate"
            );
        }
    }
    let mut out = after.to_json();
    if let Some(map) = out.as_object_mut() {
        map.insert("notified".into(), notified);
    }
    Ok(Json(out))
}

/// Email active operators of newly-required roles (+ tenant
/// owner emails when tenantForce owner becomes required).
/// Returns attempted/sent/failed counts; every failure is logged
/// with the recipient role only (addresses stay out of logs
/// beyond the mail transport's own sent line).
async fn notify_required(
    state: &PlatformState,
    op: &OperatorContext,
    roles: &[&'static str],
    owner_force: bool,
    grace_days: i64,
) -> Value {
    let role_list: Vec<String> = roles.iter().map(|r| r.to_string()).collect();
    let recipients = state
        .read(op, "settings.mfa-policy.notify", |conn| {
            Box::pin(async move {
                let mut emails: Vec<String> = Vec::new();
                if !role_list.is_empty() {
                    let rows: Vec<(String,)> = sqlx::query_as(
                        r#"SELECT email FROM "PlatformUser"
                           WHERE role::text = ANY($1) AND status::text = 'ACTIVE'
                             AND email IS NOT NULL AND email <> ''"#,
                    )
                    .bind(&role_list[..])
                    .fetch_all(&mut *conn)
                    .await
                    .map_err(|e| {
                        tracing::error!(error = %e, "mfa-policy notify operator query failed");
                        ApiError(ecomate_core::error::HttpError::internal())
                    })?;
                    emails.extend(rows.into_iter().map(|r| r.0));
                }
                if owner_force {
                    let rows: Vec<(String,)> = sqlx::query_as(
                        r#"SELECT DISTINCT "ownerEmail" FROM "Tenant"
                           WHERE status::text <> 'DELETED'
                             AND "ownerEmail" IS NOT NULL AND "ownerEmail" <> ''"#,
                    )
                    .fetch_all(&mut *conn)
                    .await
                    .map_err(|e| {
                        tracing::error!(error = %e, "mfa-policy notify tenant query failed");
                        ApiError(ecomate_core::error::HttpError::internal())
                    })?;
                    emails.extend(rows.into_iter().map(|r| r.0));
                }
                emails.sort();
                emails.dedup();
                Ok::<_, ApiError>(emails)
            })
        })
        .await;
    let recipients = match recipients {
        Ok(list) => list,
        Err(e) => {
            tracing::error!(error = %e.0.message, "settings.mfa_policy.notify_recipients_failed");
            return json!({ "attempted": 0, "sent": 0, "failed": 0 });
        }
    };
    if recipients.is_empty() {
        return json!({ "attempted": 0, "sent": 0, "failed": 0 });
    }
    let rows = match state
        .read(op, "settings.mfa-policy.notify", |conn| {
            Box::pin(async move { repo::load_rows(conn).await })
        })
        .await
    {
        Ok(rows) => rows,
        Err(e) => {
            tracing::error!(error = %e.0.message, "settings.mfa_policy.notify_settings_failed");
            return json!({
                "attempted": recipients.len(), "sent": 0, "failed": recipients.len()
            });
        }
    };
    let smtp = smtp_effective(&rows, &env_of);
    let branding = value::branding_view(&rows);
    let platform_name = branding["platformName"].as_str().unwrap_or("EcoMate");
    let support = branding["supportEmail"].as_str().unwrap_or("");
    let (subject, text, html) = policy_required_mail(platform_name, grace_days);
    let mut sent = 0usize;
    let mut failed = 0usize;
    for to in &recipients {
        let outcome = mail::send_message(
            &smtp,
            platform_name,
            support,
            &mail::OutgoingMail {
                to: to.clone(),
                subject: subject.clone(),
                text: Some(text.clone()),
                html: Some(html.clone()),
                reply_to: None,
            },
        )
        .await;
        match outcome {
            Ok(()) => sent += 1,
            Err(e) => {
                failed += 1;
                tracing::warn!(
                    error = %e.0.message,
                    "settings.mfa_policy.notify_send_failed"
                );
            }
        }
    }
    tracing::info!(
        attempted = recipients.len(),
        sent,
        failed,
        "settings.mfa_policy.notified"
    );
    json!({ "attempted": recipients.len(), "sent": sent, "failed": failed })
}

/// Policy-required mail, English + Bangla lines (Boss: both
/// acceptable; never mix within one sentence).
pub(crate) fn policy_required_mail(
    platform_name: &str,
    grace_days: i64,
) -> (String, String, String) {
    let subject = format!("{platform_name}: two-factor authentication is now required");
    let text = format!(
        "Two-factor authentication (MFA) is now required for your {platform_name} account. \
         Please sign in and set it up within {grace_days} day(s); after that, access is \
         limited to account setup until MFA is enabled.\n\
         আপনার {platform_name} অ্যাকাউন্টের জন্য এখন টু-ফ্যাক্টর অথেনটিকেশন (MFA) বাধ্যতামূলক। \
         অনুগ্রহ করে সাইন ইন করে {grace_days} দিনের মধ্যে এটি চালু করুন; এরপর MFA চালু না করা \
         পর্যন্ত অ্যাক্সেস সীমিত থাকবে।"
    );
    let html = format!(
        "<p>Two-factor authentication (MFA) is now required for your {platform_name} account. \
         Please sign in and set it up within {grace_days} day(s); after that, access is \
         limited to account setup until MFA is enabled.</p>\
         <p>আপনার {platform_name} অ্যাকাউন্টের জন্য এখন টু-ফ্যাক্টর অথেনটিকেশন (MFA) বাধ্যতামূলক। \
         অনুগ্রহ করে সাইন ইন করে {grace_days} দিনের মধ্যে এটি চালু করুন।</p>"
    );
    (subject, text, html)
}

/// GET /api/internal/settings/mfa-policy (service token).
pub async fn internal_mfa_policy(
    State(state): State<PlatformState>,
    headers: HeaderMap,
) -> HandlerResult {
    crate::internal::guard(&state, &headers)?;
    let policy = load_policy_system(&state).await?;
    Ok(Json(policy.to_json()))
}

/// Platform required-not-enrolled gate allowlist: own profile
/// (me), logout, the policy itself (SUPERADMIN authority escape
/// hatch), health. Enrolment lives on the auth service.
pub fn gate_allows(method: &str, path: &str) -> bool {
    matches!(
        (method, path),
        ("GET", "/api/auth/me")
            | ("PATCH", "/api/auth/me")
            | ("POST", "/api/auth/logout")
            | ("POST", "/api/auth/change-password")
            | ("GET", "/api/auth/me/sessions")
            | ("POST", "/api/auth/me/sessions/revoke")
            | ("POST", "/api/auth/me/sessions/revoke-others")
            | ("GET", "/api/auth/me/notifications")
            | ("GET", "/api/settings/mfa-policy")
            | ("PATCH", "/api/settings/mfa-policy")
    ) || path.starts_with("/api/health")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn newly_required_transitions() {
        let before = PlatformMfaPolicy {
            platform: [MfaPolicy::Optional; 4],
            ..Default::default()
        };
        let mut after = before.clone();
        after.platform[1] = MfaPolicy::Required; // BILLING
        after.tenant_force_owner = MfaForce::Forced(MfaPolicy::Required);
        let (roles, owner, admin) = newly_required(&before, &after, true);
        assert_eq!(roles, vec!["BILLING"]);
        assert!(owner);
        assert!(!admin);
        // Already required -> no re-notify.
        let (roles, owner, _) = newly_required(&after, &after, true);
        assert!(roles.is_empty() && !owner);
        // Env kill switch: SUPERADMIN required in policy is not
        // effective, so no notification.
        let mut after2 = before.clone();
        after2.platform[0] = MfaPolicy::Required;
        let (roles, _, _) = newly_required(&before, &after2, false);
        assert!(roles.is_empty());
    }

    #[test]
    fn gate_allowlist_is_narrow() {
        assert!(gate_allows("GET", "/api/auth/me"));
        assert!(gate_allows("PATCH", "/api/settings/mfa-policy"));
        assert!(gate_allows("POST", "/api/auth/logout"));
        assert!(gate_allows("GET", "/api/auth/me/sessions"));
        assert!(gate_allows("POST", "/api/auth/me/sessions/revoke"));
        assert!(!gate_allows("GET", "/api/tenants"));
        assert!(!gate_allows("POST", "/api/users"));
        assert!(!gate_allows("DELETE", "/api/auth/me"));
    }
}
