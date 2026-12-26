//! Internal service routes (x-platform-service-token, timing-safe).
//! Split from http.rs (600-line module rule).

use axum::Json;
use axum::extract::{Query, State};
use axum::http::{HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use serde::Deserialize;
use serde_json::{Value, json};
use subtle::ConstantTimeEq;

use crate::errors::{AuthError, AuthResult};
use crate::repo;
use crate::service::AuthState;

fn check_internal(state: &AuthState, headers: &HeaderMap) -> AuthResult<()> {
    let presented = headers
        .get("x-platform-service-token")
        .and_then(|v| v.to_str().ok())
        .unwrap_or_default();
    let expected = state.config.internal_secret.as_bytes();
    if presented.len() != expected.len() || !bool::from(presented.as_bytes().ct_eq(expected)) {
        return Err(AuthError {
            status: StatusCode::UNAUTHORIZED,
            code: "unauthorized",
            message: "unauthorized".into(),
            retry_after: None,
        });
    }
    Ok(())
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct MembershipQuery {
    organization_id: Option<String>,
    user_id: Option<String>,
}

pub(crate) async fn internal_membership(
    State(state): State<AuthState>,
    headers: HeaderMap,
    Query(q): Query<MembershipQuery>,
) -> AuthResult<Response> {
    check_internal(&state, &headers)?;
    let (Some(org), Some(user)) = (q.organization_id, q.user_id) else {
        return Ok((
            StatusCode::BAD_REQUEST,
            Json(json!({ "error": "organizationId_and_userId_required" })),
        )
            .into_response());
    };
    let role = repo::membership_role(&state.pool, &org, &user).await?;
    Ok(Json(json!({ "role": role })).into_response())
}

pub(crate) async fn internal_memberships(
    State(state): State<AuthState>,
    headers: HeaderMap,
    Query(q): Query<MembershipQuery>,
) -> AuthResult<Response> {
    check_internal(&state, &headers)?;
    let Some(org) = q.organization_id else {
        return Ok((
            StatusCode::BAD_REQUEST,
            Json(json!({ "error": "organizationId_required" })),
        )
            .into_response());
    };
    let members = repo::list_members(&state.pool, &org).await?;
    let list: Vec<Value> = members
        .iter()
        .map(|m| json!({ "userId": m.user_id, "role": m.role }))
        .collect();
    Ok(Json(json!({ "members": list })).into_response())
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct MfaResetBody {
    user_id: Option<String>,
    email: Option<String>,
    #[allow(dead_code)]
    actor_id: Option<String>,
    #[allow(dead_code)]
    reason: Option<String>,
}

/// POST /internal/mfa/reset (service token): admin MFA reset —
/// deletes twoFactor, clears twoFactorEnabled, revokes all
/// sessions, emails the user. Actor authorization (SUPERADMIN /
/// tenant owner, not self, not impersonated) is enforced by the
/// calling service before this leg.
pub(crate) async fn internal_mfa_reset(
    State(state): State<AuthState>,
    headers: HeaderMap,
    axum::Json(body): axum::Json<MfaResetBody>,
) -> AuthResult<Response> {
    check_internal(&state, &headers)?;
    let result =
        crate::mfa::reset_mfa(&state, body.user_id.as_deref(), body.email.as_deref()).await?;
    Ok(Json(result).into_response())
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct MfaTenantPolicyBody {
    organization_id: String,
    policy: Value,
}

/// POST /internal/mfa-policy/tenant (service token): mirror a
/// tenant MFA policy into organization.metadata.mfaPolicy.
/// Tenant-api is the writer; values are re-clamped on parse so
/// staff/customer can never become required through the mirror.
pub(crate) async fn internal_mfa_tenant_policy(
    State(state): State<AuthState>,
    headers: HeaderMap,
    axum::Json(body): axum::Json<MfaTenantPolicyBody>,
) -> AuthResult<Response> {
    check_internal(&state, &headers)?;
    let policy = ecomate_core::mfa_policy::TenantMfaPolicy::from_json(&body.policy);
    crate::mfa::mirror_tenant_policy(&state, &body.organization_id, &policy).await?;
    Ok(Json(json!({ "success": true })).into_response())
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct UsersActivityBody {
    #[serde(default)]
    ids: Vec<String>,
    #[serde(default)]
    emails: Vec<String>,
}

/// POST /internal/users/activity (service token): bulk real
/// `lastActiveAt` (max session refresh) + `twoFactorEnabled` for
/// platform/tenant user lists. Read-only; absent user = absent
/// row (caller renders —, never a fake off/epoch). Capped so a
/// caller bug cannot turn this into a full-table export.
pub(crate) async fn internal_users_activity(
    State(state): State<AuthState>,
    headers: HeaderMap,
    axum::Json(body): axum::Json<UsersActivityBody>,
) -> AuthResult<Response> {
    check_internal(&state, &headers)?;
    let mut ids = body.ids;
    let mut emails: Vec<String> = body.emails.iter().map(|e| e.to_ascii_lowercase()).collect();
    ids.truncate(200);
    emails.truncate(200);
    if ids.is_empty() && emails.is_empty() {
        return Ok(Json(json!({ "users": [] })).into_response());
    }
    let rows = repo::users_activity(&state.pool, &ids, &emails)
        .await
        .map_err(|e| AuthError::internal_logged("internal.users_activity", e))?;
    let users: Vec<Value> = rows
        .into_iter()
        .map(|(id, email, two_factor, last_active)| {
            json!({
                "id": id,
                "email": email,
                "twoFactorEnabled": two_factor,
                "lastActiveAt": last_active,
            })
        })
        .collect();
    Ok(Json(json!({ "users": users })).into_response())
}
