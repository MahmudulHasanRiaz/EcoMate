//! Tenant MFA policy: `GET/PUT /api/settings/mfa-policy`.
//! Contract: `{policy:{owner,admin,employee,cashier,
//! packing_assistant,customer},platformForce:{owner,admin},
//! effective:{…same roles}}`; defaults all `optional`.
//! PUT is owner-only (backend `superadmin`); staff/customer
//! `required` is clamped to `optional` server-side and reported
//! in `clamped`. Stored as `SystemSetting mfa_policy` JSON text
//! (generic `set_key` is blocked for this key) and mirrored to
//! auth `organization.metadata.mfaPolicy` so enrolment/disable
//! context resolution sees it; a mirror failure after the DB
//! write answers 502 naming the saved-but-unmirrored state
//! (retry PUT/GET heals — GET re-mirrors best-effort).
//! Writes land an `AuditLog` entry in the same tx.

use axum::Json;
use axum::extract::{Extension, State};
use ecomate_core::error::HttpError;
use ecomate_core::mfa_policy::{
    MfaPolicy, PlatformMfaPolicy, TENANT_ROLES, TenantMfaPolicy, effective_tenant_policy,
};
use ecomate_db::{AccessMode, TxOptions, with_tenant};
use serde_json::{Map, Value, json};
use uuid::Uuid;

use super::dto::{ApiError, HandlerResult};
use super::handlers::{SettingsState, ro, rw, tenant};
use super::repo;
use crate::guard::{AuthUser, UserRole};
use crate::tenant_middleware::TenantContext;

fn actor(user: &Option<Extension<AuthUser>>) -> Result<&AuthUser, ApiError> {
    user.as_ref()
        .map(|Extension(u)| u)
        .ok_or_else(|| ApiError(HttpError::unauthorized("Unauthorized")))
}

/// Load the stored tenant policy inside a tenant tx.
pub(crate) async fn load_tenant_policy(
    conn: &mut sqlx::PgConnection,
    t: Uuid,
) -> Result<TenantMfaPolicy, ApiError> {
    let row: Option<(String,)> = sqlx::query_as(
        r#"SELECT value FROM "SystemSetting"
           WHERE tenant_id = $1::uuid AND key = 'mfa_policy' LIMIT 1"#,
    )
    .bind(t)
    .fetch_optional(&mut *conn)
    .await
    .map_err(repo::db_err)?;
    Ok(row
        .and_then(|(raw,)| serde_json::from_str::<Value>(&raw).ok())
        .map(|v| TenantMfaPolicy::from_json(&v))
        .unwrap_or_default())
}

/// Contract response shape (+ `updatedAt`).
pub(crate) fn policy_response(platform: &PlatformMfaPolicy, tenant: &TenantMfaPolicy) -> Value {
    let mut effective = Map::new();
    for role in TENANT_ROLES {
        effective.insert(
            role.to_string(),
            json!(effective_tenant_policy(platform, tenant, role).as_str()),
        );
    }
    json!({
        "policy": tenant.policy_json(),
        "platformForce": {
            "owner": platform.tenant_force_owner.as_str(),
            "admin": platform.tenant_force_admin.as_str(),
        },
        "effective": Value::Object(effective),
        "updatedAt": tenant.updated_at,
    })
}

fn auth_base() -> String {
    std::env::var("AUTH_INTERNAL_URL")
        .ok()
        .filter(|v| !v.is_empty())
        .or_else(|| {
            std::env::var("AUTH_SERVICE_URL")
                .ok()
                .filter(|v| !v.is_empty())
        })
        .unwrap_or_else(|| "http://auth:4200".to_string())
        .trim_end_matches('/')
        .to_string()
}

/// Mirror the policy to auth (service token). Err = named
/// reason, never a silent skip.
pub(crate) async fn mirror_to_auth(t: Uuid, policy: &TenantMfaPolicy) -> Result<(), String> {
    let secret = std::env::var("INTERNAL_SERVICE_SECRET").unwrap_or_default();
    if secret.is_empty() {
        return Err("INTERNAL_SERVICE_SECRET missing".into());
    }
    let client = reqwest::Client::builder()
        .timeout(std::time::Duration::from_secs(10))
        .build()
        .map_err(|_| "client build failed".to_string())?;
    let resp = client
        .post(format!("{}/internal/mfa-policy/tenant", auth_base()))
        .header("x-platform-service-token", secret)
        .json(&json!({
            "organizationId": t.to_string(),
            "policy": policy.to_json(),
        }))
        .send()
        .await
        .map_err(|_| "auth service unreachable".to_string())?;
    if resp.status().is_success() {
        Ok(())
    } else {
        Err(format!("auth HTTP {}", resp.status().as_u16()))
    }
}

/// GET /api/settings/mfa-policy (owner/admin).
pub async fn get_mfa_policy(
    State(s): State<SettingsState>,
    ctx: Option<Extension<TenantContext>>,
    user: Option<Extension<AuthUser>>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    let u = actor(&user)?;
    if !matches!(u.role, UserRole::Superadmin | UserRole::Admin) {
        return Err(ApiError::forbidden(
            "Only the owner or an admin may view the MFA policy",
        ));
    }
    let policy = with_tenant(&s.db, t, ro(), |conn| {
        Box::pin(async move { load_tenant_policy(conn, t).await })
    })
    .await?;
    // Heal a lost mirror best-effort (never fail the read).
    if policy.updated_at.is_some()
        && let Err(reason) = mirror_to_auth(t, &policy).await
    {
        tracing::warn!(reason, "tenant.mfa_policy.remirror_failed");
    }
    let platform = crate::guard::mfa::platform_mfa_policy().await;
    Ok(Json(policy_response(&platform, &policy)))
}

/// PUT /api/settings/mfa-policy (owner only, not impersonated).
pub async fn put_mfa_policy(
    State(s): State<SettingsState>,
    ctx: Option<Extension<TenantContext>>,
    user: Option<Extension<AuthUser>>,
    Json(body): Json<Value>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    let u = actor(&user)?;
    if u.role != UserRole::Superadmin {
        return Err(ApiError::forbidden(
            "Only the owner may change the MFA policy",
        ));
    }
    if u.impersonated {
        return Err(ApiError::forbidden(
            "MFA policy cannot be changed during an impersonated session",
        ));
    }
    let actor_id = u.user_id.clone();
    let actor_central = u.central_user_id.clone();
    let now = time::OffsetDateTime::now_utc().unix_timestamp();
    let (before, after, clamped) = with_tenant(&s.db, t, rw(), |conn| {
        Box::pin(async move {
            let before = load_tenant_policy(conn, t).await?;
            let (mut after, clamped) = before.merge_put(&body).map_err(ApiError::bad)?;
            after.updated_at = Some(now);
            repo::upsert_setting(conn, t, "mfa_policy", &after.to_json().to_string()).await?;
            // Audit entry in the same tx (AuditLog shape used by
            // courier credential reveal).
            sqlx::query(
                r#"INSERT INTO "AuditLog"
                     (tenant_id, id, action, "entityType", "entityId",
                      metadata, "createdAt")
                   VALUES ($1::uuid, gen_random_uuid()::text,
                     'settings.mfa_policy.update',
                     'SystemSetting', 'mfa_policy', $2::jsonb, now())"#,
            )
            .bind(t)
            .bind(
                json!({
                    "actorUserId": actor_id,
                    "actorCentralUserId": actor_central,
                    "before": before.policy_json(),
                    "after": after.policy_json(),
                    "clamped": clamped,
                })
                .to_string(),
            )
            .execute(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            Ok::<_, ApiError>((before, after, clamped))
        })
    })
    .await?;

    // Mirror to auth: enrolment/disable enforcement reads it.
    // DB write already landed; failure is a loud 502, retry heals.
    if let Err(reason) = mirror_to_auth(t, &after).await {
        tracing::error!(reason, "tenant.mfa_policy.mirror_failed");
        return Err(ApiError(HttpError::new(
            502,
            format!(
                "MFA policy saved but could not be mirrored to the auth service ({reason}); retry the save"
            ),
        )));
    }

    let platform = crate::guard::mfa::platform_mfa_policy().await;
    // Notify owner/admin accounts whose effective policy newly
    // becomes required (best effort via platform auth-mail).
    let newly: Vec<&str> = ["owner", "admin"]
        .into_iter()
        .filter(|role| {
            effective_tenant_policy(&platform, &before, role) != MfaPolicy::Required
                && effective_tenant_policy(&platform, &after, role) == MfaPolicy::Required
        })
        .collect();
    let notified = if newly.is_empty() {
        json!({ "attempted": 0, "sent": 0, "failed": 0 })
    } else {
        notify_required(&s, t, &newly).await
    };

    let mut out = policy_response(&platform, &after);
    if let Some(map) = out.as_object_mut() {
        map.insert("clamped".into(), json!(clamped));
        map.insert("notified".into(), notified);
    }
    Ok(Json(out))
}

/// Email owner/admin profile addresses for newly-required roles
/// via the platform auth-mail relay (kind `mfa-policy-required`,
/// EN+BN template platform-side). Membership roles come from
/// auth internal memberships; any leg failure is counted/logged.
async fn notify_required(s: &SettingsState, t: Uuid, roles: &[&str]) -> Value {
    let secret = std::env::var("INTERNAL_SERVICE_SECRET").unwrap_or_default();
    let platform_base = std::env::var("PLATFORM_API_URL").unwrap_or_default();
    if secret.is_empty() || platform_base.trim().is_empty() {
        tracing::warn!("tenant.mfa_policy.notify_unconfigured");
        return json!({ "attempted": 0, "sent": 0, "failed": 0 });
    }
    // Central member roles for this org.
    let client = match reqwest::Client::builder()
        .timeout(std::time::Duration::from_secs(10))
        .build()
    {
        Ok(c) => c,
        Err(_) => return json!({ "attempted": 0, "sent": 0, "failed": 0 }),
    };
    let members: Vec<(String, String)> = match client
        .get(format!(
            "{}/internal/memberships?organizationId={t}",
            auth_base()
        ))
        .header("x-platform-service-token", &secret)
        .send()
        .await
    {
        Ok(resp) if resp.status().is_success() => {
            let body: Value = resp.json().await.unwrap_or(Value::Null);
            body["members"]
                .as_array()
                .cloned()
                .unwrap_or_default()
                .iter()
                .filter_map(|m| {
                    Some((
                        m["userId"].as_str()?.to_string(),
                        m["role"].as_str()?.to_string(),
                    ))
                })
                .filter(|(_, role)| role.split(',').any(|r| roles.contains(&r.trim())))
                .collect()
        }
        _ => {
            tracing::warn!("tenant.mfa_policy.notify_memberships_failed");
            return json!({ "attempted": 0, "sent": 0, "failed": 0 });
        }
    };
    if members.is_empty() {
        return json!({ "attempted": 0, "sent": 0, "failed": 0 });
    }
    let central_ids: Vec<String> = members.into_iter().map(|(id, _)| id).collect();
    let emails: Vec<String> = match with_tenant(
        &s.db,
        t,
        TxOptions {
            access_mode: AccessMode::ReadOnly,
            ..TxOptions::default()
        },
        |conn| {
            Box::pin(async move {
                let rows: Vec<(String,)> = sqlx::query_as(
                    r#"SELECT DISTINCT email FROM "User"
                       WHERE tenant_id = $1::uuid
                         AND "betterAuthUserId" = ANY($2)
                         AND email IS NOT NULL AND email <> ''"#,
                )
                .bind(t)
                .bind(&central_ids[..])
                .fetch_all(&mut *conn)
                .await
                .map_err(repo::db_err)?;
                Ok::<_, ApiError>(rows.into_iter().map(|r| r.0).collect::<Vec<_>>())
            })
        },
    )
    .await
    {
        Ok(list) => list,
        Err(e) => {
            tracing::warn!(error = %e.0.message, "tenant.mfa_policy.notify_emails_failed");
            return json!({ "attempted": 0, "sent": 0, "failed": 0 });
        }
    };
    let base = platform_base.trim().trim_end_matches('/');
    let base = if base.ends_with("/api") {
        base.to_string()
    } else {
        format!("{base}/api")
    };
    let mut sent = 0usize;
    let mut failed = 0usize;
    for to in &emails {
        let outcome = client
            .post(format!("{base}/internal/auth-mail/send"))
            .header("x-platform-service-token", &secret)
            .json(&json!({ "to": to, "kind": "mfa-policy-required" }))
            .send()
            .await;
        match outcome {
            Ok(resp) if resp.status().is_success() => sent += 1,
            _ => {
                failed += 1;
                tracing::warn!("tenant.mfa_policy.notify_send_failed");
            }
        }
    }
    json!({ "attempted": emails.len(), "sent": sent, "failed": failed })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn response_shape_matches_contract() {
        let platform = PlatformMfaPolicy::default();
        let tenant = TenantMfaPolicy::default();
        let out = policy_response(&platform, &tenant);
        for role in TENANT_ROLES {
            assert_eq!(out["policy"][role], "optional", "{role}");
            assert_eq!(out["effective"][role], "optional", "{role}");
        }
        assert_eq!(out["platformForce"]["owner"], "inherit");
        assert_eq!(out["platformForce"]["admin"], "inherit");
    }

    #[test]
    fn effective_reflects_force() {
        let platform = PlatformMfaPolicy {
            tenant_force_owner: ecomate_core::mfa_policy::MfaForce::Forced(MfaPolicy::Required),
            ..Default::default()
        };
        let mut tenant = TenantMfaPolicy::default();
        tenant.policy[0] = MfaPolicy::Disabled;
        let out = policy_response(&platform, &tenant);
        assert_eq!(out["policy"]["owner"], "disabled");
        assert_eq!(out["effective"]["owner"], "required");
        assert_eq!(out["platformForce"]["owner"], "required");
    }
}
