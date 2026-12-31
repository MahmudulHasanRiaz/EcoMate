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
pub(crate) struct ImpersonationIssueBody {
    organization_id: Option<String>,
}

/// POST /internal/impersonation/issue (service token + forwarded
/// operator session cookie): mint the one-time impersonation
/// handoff. This handler was never wired, so console
/// Impersonate always 404'd even though the issue logic existed.
pub(crate) async fn internal_impersonation_issue(
    State(state): State<AuthState>,
    headers: HeaderMap,
    axum::Json(body): axum::Json<ImpersonationIssueBody>,
) -> AuthResult<Response> {
    check_internal(&state, &headers)?;
    let cookie = headers
        .get("cookie")
        .and_then(|v| v.to_str().ok())
        .unwrap_or_default();
    let organization_id = body.organization_id.as_deref().unwrap_or_default();
    let issued =
        crate::impersonation_issue::impersonation_issue(&state, cookie, organization_id).await?;
    Ok(Json(issued).into_response())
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

/// Tenant staff org roles (Node TENANT_ORG_ROLES).
const TENANT_ORG_ROLES: [&str; 5] = ["owner", "admin", "cashier", "packing_assistant", "employee"];

fn normalize_email(raw: Option<&Value>) -> Option<String> {
    let email = raw?.as_str()?.trim().to_lowercase();
    email.contains('@').then_some(email)
}

fn public_user(u: &crate::model::UserRow) -> Value {
    json!({
        "id": u.id,
        "name": u.name,
        "email": u.email,
        "emailVerified": u.email_verified,
        "role": u.role,
        "platformRole": u.platform_role,
        "createdAt": crate::model::iso_ms(u.created_at),
    })
}

fn err_json(status: StatusCode, error: &str) -> Response {
    (status, Json(json!({ "error": error }))).into_response()
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ByEmailQuery {
    email: Option<String>,
}

/// GET /internal/users/by-email?email= (service token): one
/// central user by email; 400 email_required, 404 user_not_found.
pub(crate) async fn internal_user_by_email(
    State(state): State<AuthState>,
    headers: HeaderMap,
    Query(q): Query<ByEmailQuery>,
) -> AuthResult<Response> {
    check_internal(&state, &headers)?;
    let Some(email) = normalize_email(q.email.as_ref().map(|e| json!(e)).as_ref()) else {
        return Ok(err_json(StatusCode::BAD_REQUEST, "email_required"));
    };
    match repo::user_by_email(&state.pool, &email)
        .await
        .map_err(|e| AuthError::internal_logged("internal.user_by_email", e))?
    {
        Some(user) => Ok(Json(public_user(&user)).into_response()),
        None => Ok(err_json(StatusCode::NOT_FOUND, "user_not_found")),
    }
}

/// POST /internal/users (service token): create a central user
/// (+ credential when a password is given, + member row when
/// organizationId/orgRole are given). No session, no mail.
/// 201 / 400 invalid_user_body / 404 organization_not_found /
/// 403 organization_member_limit / 409 email_exists.
pub(crate) async fn internal_create_user(
    State(state): State<AuthState>,
    headers: HeaderMap,
    axum::Json(body): axum::Json<Value>,
) -> AuthResult<Response> {
    check_internal(&state, &headers)?;
    let email = normalize_email(body.get("email"));
    let name = body.get("name").and_then(Value::as_str);
    let password = body.get("password");
    let email_verified = body.get("emailVerified");
    let organization_id = body.get("organizationId");
    let org_role = body.get("orgRole");
    let valid = email.is_some()
        && name.is_some_and(|n| !n.trim().is_empty())
        && password.is_none_or(|p| p.as_str().is_some_and(|s| s.chars().count() >= 8))
        && email_verified.is_none_or(Value::is_boolean)
        && organization_id.is_none_or(Value::is_string)
        && org_role.is_none_or(|r| r.as_str().is_some_and(|s| TENANT_ORG_ROLES.contains(&s)))
        && (org_role.is_none() || organization_id.is_some());
    if !valid {
        return Ok(err_json(StatusCode::BAD_REQUEST, "invalid_user_body"));
    }
    let email = email.unwrap_or_default();
    let name = name.unwrap_or_default().trim().to_string();
    let organization_id = organization_id.and_then(Value::as_str);
    let org_role = org_role.and_then(Value::as_str);
    if let Some(org_id) = organization_id {
        if repo::org_by_id(&state.pool, org_id)
            .await
            .map_err(|e| AuthError::internal_logged("internal.create_user.org", e))?
            .is_none()
        {
            return Ok(err_json(StatusCode::NOT_FOUND, "organization_not_found"));
        }
        let count = crate::repo_internal::member_count(&state.pool, org_id)
            .await
            .map_err(|e| AuthError::internal_logged("internal.create_user.members", e))?;
        if count >= state.config.membership_limit {
            return Ok(err_json(StatusCode::FORBIDDEN, "organization_member_limit"));
        }
    }
    let hash = match password.and_then(Value::as_str) {
        Some(pw) => Some(crate::service::hash_password_bounded(&state, pw.to_string()).await?),
        None => None,
    };
    let id = uuid::Uuid::new_v4().to_string();
    // D7 flip: default verified — a system-created password user
    // must never lose its credential on first OTP login.
    let verified = email_verified.and_then(Value::as_bool).unwrap_or(true);
    let created = crate::repo_internal::insert_internal_user(
        &state.pool,
        &id,
        &name,
        &email,
        verified,
        hash.as_deref(),
        organization_id,
        org_role,
        time::OffsetDateTime::now_utc(),
    )
    .await
    .map_err(|e| AuthError::internal_logged("internal.create_user", e))?;
    if !created {
        return Ok(err_json(StatusCode::CONFLICT, "email_exists"));
    }
    tracing::info!(user_id = %id, "auth.user.created");
    let mut out = json!({ "id": id, "email": email, "emailVerified": verified });
    if let (Some(org_id), Some(role)) = (organization_id, org_role) {
        out["organizationId"] = json!(org_id);
        out["orgRole"] = json!(role);
    }
    Ok((StatusCode::CREATED, Json(out)).into_response())
}

/// PATCH /internal/users/{id} (service token): update name /
/// email / password (re-hashed, credential upserted) /
/// emailVerified / member row (orgRole null removes it).
/// 200 / 400 / 403 member limit / 404 / 409 email_exists.
pub(crate) async fn internal_update_user(
    State(state): State<AuthState>,
    headers: HeaderMap,
    axum::extract::Path(user_id): axum::extract::Path<String>,
    axum::Json(body): axum::Json<Value>,
) -> AuthResult<Response> {
    check_internal(&state, &headers)?;
    let name = body.get("name");
    let email_raw = body.get("email");
    let email = email_raw.map(|v| normalize_email(Some(v)));
    let password = body.get("password");
    let email_verified = body.get("emailVerified");
    let organization_id = body.get("organizationId");
    let org_role = body.get("orgRole");
    let valid = name.is_none_or(|n| n.as_str().is_some_and(|s| !s.trim().is_empty()))
        && email.as_ref().is_none_or(Option::is_some)
        && password.is_none_or(|p| p.as_str().is_some_and(|s| s.chars().count() >= 8))
        && email_verified.is_none_or(Value::is_boolean)
        && organization_id.is_none_or(Value::is_string)
        && org_role.is_none_or(|r| {
            r.is_null() || r.as_str().is_some_and(|s| TENANT_ORG_ROLES.contains(&s))
        })
        && (org_role.is_none() || organization_id.is_some());
    if !valid {
        return Ok(err_json(StatusCode::BAD_REQUEST, "invalid_user_body"));
    }
    let existing = repo::user_by_id(&state.pool, &user_id)
        .await
        .map_err(|e| AuthError::internal_logged("internal.update_user.load", e))?;
    let Some(existing) = existing else {
        return Ok(err_json(StatusCode::NOT_FOUND, "user_not_found"));
    };
    let email = email.flatten();
    if let Some(new_email) = &email
        && *new_email != existing.email
        && repo::user_by_email(&state.pool, new_email)
            .await
            .map_err(|e| AuthError::internal_logged("internal.update_user.clash", e))?
            .is_some()
    {
        return Ok(err_json(StatusCode::CONFLICT, "email_exists"));
    }
    let organization_id = organization_id.and_then(Value::as_str);
    if let Some(org_id) = organization_id
        && repo::org_by_id(&state.pool, org_id)
            .await
            .map_err(|e| AuthError::internal_logged("internal.update_user.org", e))?
            .is_none()
    {
        return Ok(err_json(StatusCode::NOT_FOUND, "organization_not_found"));
    }
    let hash = match password.and_then(Value::as_str) {
        Some(pw) => Some(crate::service::hash_password_bounded(&state, pw.to_string()).await?),
        None => None,
    };
    let org_role_opt = org_role.map(|r| r.as_str());
    let ok = crate::repo_internal::update_internal_user(
        &state.pool,
        &user_id,
        name.and_then(Value::as_str).map(str::trim),
        email.as_deref(),
        email_verified.and_then(Value::as_bool),
        hash.as_deref(),
        organization_id,
        org_role_opt,
        state.config.membership_limit,
        time::OffsetDateTime::now_utc(),
    )
    .await
    .map_err(|e| AuthError::internal_logged("internal.update_user", e))?;
    if !ok {
        return Ok(err_json(StatusCode::FORBIDDEN, "organization_member_limit"));
    }
    let updated = repo::user_by_id(&state.pool, &user_id)
        .await
        .map_err(|e| AuthError::internal_logged("internal.update_user.reload", e))?
        .unwrap_or(existing);
    tracing::info!(user_id = %user_id, "auth.user.updated");
    let mut out = public_user(&updated);
    if let Some(org_id) = organization_id {
        out["organizationId"] = json!(org_id);
        out["orgRole"] = json!(org_role_opt.flatten());
    }
    Ok(Json(out).into_response())
}

/// POST /internal/organizations/provision (service token):
/// adapter-level org + owner-member create for provisioning
/// (org id === tenant id). Idempotent for the exact tenant org.
/// 201 / 400 userId_name_slug_required / 403 org limit /
/// 404 user_not_found / 409 ORGANIZATION_ALREADY_EXISTS.
pub(crate) async fn internal_provision_organization(
    State(state): State<AuthState>,
    headers: HeaderMap,
    axum::Json(body): axum::Json<Value>,
) -> AuthResult<Response> {
    check_internal(&state, &headers)?;
    let user_id = body.get("userId").and_then(Value::as_str);
    let name = body.get("name").and_then(Value::as_str);
    let slug = body.get("slug").and_then(Value::as_str);
    let organization_id = body
        .get("organizationId")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty());
    let (Some(user_id), Some(name), Some(slug)) = (
        user_id.filter(|s| !s.is_empty()),
        name.filter(|s| !s.is_empty()),
        slug.filter(|s| !s.is_empty()),
    ) else {
        return Ok(err_json(
            StatusCode::BAD_REQUEST,
            "userId_name_slug_required",
        ));
    };
    use crate::repo_internal::ProvisionOrg;
    let outcome = crate::repo_internal::provision_organization(
        &state.pool,
        user_id,
        name,
        slug,
        organization_id,
        state.config.org_limit,
        time::OffsetDateTime::now_utc(),
    )
    .await
    .map_err(|e| AuthError::internal_logged("internal.provision_org", e))?;
    match outcome {
        ProvisionOrg::Done { id, name, slug } => {
            tracing::info!(organization_id = %id, user_id, "auth.organization.provisioned");
            Ok((
                StatusCode::CREATED,
                Json(json!({ "id": id, "name": name, "slug": slug })),
            )
                .into_response())
        }
        ProvisionOrg::UserNotFound => Ok(err_json(StatusCode::NOT_FOUND, "user_not_found")),
        ProvisionOrg::AlreadyExists => Ok(err_json(
            StatusCode::CONFLICT,
            "ORGANIZATION_ALREADY_EXISTS",
        )),
        ProvisionOrg::LimitReached => Ok(err_json(
            StatusCode::FORBIDDEN,
            "YOU_HAVE_REACHED_THE_MAXIMUM_NUMBER_OF_ORGANIZATIONS",
        )),
    }
}
