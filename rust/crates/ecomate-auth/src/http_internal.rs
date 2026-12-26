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

/// Timing-safe service-token match. An empty expected secret
/// never matches (fail closed even if config validation is
/// bypassed); length mismatch rejects before the compare.
pub(crate) fn service_token_ok(presented: &str, expected: &str) -> bool {
    !expected.is_empty()
        && presented.len() == expected.len()
        && bool::from(presented.as_bytes().ct_eq(expected.as_bytes()))
}

fn check_internal(state: &AuthState, headers: &HeaderMap) -> AuthResult<()> {
    let presented = headers
        .get("x-platform-service-token")
        .and_then(|v| v.to_str().ok())
        .unwrap_or_default();
    if !service_token_ok(presented, &state.config.internal_secret) {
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
pub(crate) struct ImpersonationIssueBody {
    organization_id: Option<String>,
}

/// POST /internal/impersonation/issue (service token + forwarded
/// operator session cookie): mint the one-time handoff URL that
/// GET /impersonation/consume redeems. Platform forwards
/// `{organizationId}` with the operator's cookie/host/origin;
/// the issued URL (raw token) is returned once, never logged.
pub(crate) async fn internal_impersonation_issue(
    State(state): State<AuthState>,
    headers: HeaderMap,
    axum::Json(body): axum::Json<ImpersonationIssueBody>,
) -> AuthResult<Response> {
    check_internal(&state, &headers)?;
    let cookie = crate::http::cookie_header(&headers);
    let result = crate::impersonation_issue::impersonation_issue(
        &state,
        &cookie,
        body.organization_id.as_deref().unwrap_or_default(),
    )
    .await?;
    Ok(Json(result).into_response())
}

#[cfg(test)]
mod tests {
    use super::service_token_ok;

    #[test]
    fn service_token_match_is_exact_and_fail_closed() {
        assert!(service_token_ok("s3cret", "s3cret"));
        assert!(!service_token_ok("s3creu", "s3cret"));
        assert!(!service_token_ok("s3cret-longer", "s3cret"));
        assert!(!service_token_ok("", "s3cret"));
        // Empty expected secret must never authenticate anyone.
        assert!(!service_token_ok("", ""));
        assert!(!service_token_ok("anything", ""));
    }
}
