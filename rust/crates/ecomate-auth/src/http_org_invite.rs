//! Invitations + dynamic roles + has-permission (BA organization
//! plugin parity, AUTH-DESIGN §5): invitation 48 h,
//! membershipLimit from config (default 100), dynamicAccessControl
//! enabled. Node configures NO `sendInvitationEmail`, so inviting
//! creates the row only — no mail is invented here.

use axum::Json;
use axum::extract::{Query, State};
use axum::http::HeaderMap;
use axum::response::{IntoResponse, Response};
use serde::Deserialize;
use serde_json::{Value, json};
use time::OffsetDateTime;

use crate::errors::{AuthError, AuthResult};
use crate::formats;
use crate::http::{cookie_header, rate_check};
use crate::http_org::{
    member_has_permission, require_member_resolved, require_permission, validate_assignable_role,
};
use crate::org_access::{self, INVITATION_TTL_SECS};
use crate::repo;
use crate::repo_org;
use crate::service::{self, AuthState};

fn invitation_expires(now: OffsetDateTime) -> OffsetDateTime {
    now + time::Duration::seconds(INVITATION_TTL_SECS)
}

async fn check_membership_limit(state: &AuthState, org_id: &str) -> AuthResult<()> {
    if repo_org::count_members(&state.pool, org_id).await? >= state.config.membership_limit {
        return Err(AuthError::bad_request(
            "MEMBERSHIP_LIMIT_REACHED",
            "Membership limit reached",
        ));
    }
    Ok(())
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct InviteMember {
    email: String,
    role: String,
    organization_id: Option<String>,
    resend: Option<bool>,
}

/// POST /organization/invite-member — invitation:create.
/// Already-member and already-invited (without resend) refuse;
/// resend refreshes expiry/role on the pending row.
pub(crate) async fn org_invite_member(
    State(state): State<AuthState>,
    headers: HeaderMap,
    Json(body): Json<InviteMember>,
) -> AuthResult<Response> {
    rate_check(&state, &headers, "/organization/invite-member")?;
    let (_s, user, member, org_id) =
        require_member_resolved(&state, &headers, body.organization_id.as_deref()).await?;
    require_permission(&state, &org_id, &member, "invitation", "create").await?;
    validate_assignable_role(&state, &org_id, &body.role).await?;
    if body.role.split(',').any(|r| r.trim() == "owner")
        && !member.role.split(',').any(|r| r.trim() == "owner")
    {
        return Err(AuthError::forbidden(
            "YOU_ARE_NOT_ALLOWED_TO_INVITE_AN_OWNER",
            "Only an owner can invite an owner",
        ));
    }
    check_membership_limit(&state, &org_id).await?;
    let email = body.email.trim().to_lowercase();
    if email.is_empty() || !email.contains('@') {
        return Err(AuthError::bad_request("INVALID_EMAIL", "Invalid email"));
    }
    if repo_org::member_by_email(&state.pool, &org_id, &email)
        .await?
        .is_some()
    {
        return Err(AuthError::bad_request(
            "USER_IS_ALREADY_A_MEMBER_OF_THIS_ORGANIZATION",
            "User is already a member of this organization",
        ));
    }
    let now = OffsetDateTime::now_utc();
    let expires = invitation_expires(now);
    if let Some(pending) = repo_org::pending_invitation(&state.pool, &org_id, &email).await? {
        if !body.resend.unwrap_or(false) {
            return Err(AuthError::bad_request(
                "USER_IS_ALREADY_INVITED_TO_THIS_ORGANIZATION",
                "User is already invited to this organization",
            ));
        }
        let refreshed =
            repo_org::refresh_invitation(&state.pool, &pending.id, &body.role, expires, &user.id)
                .await?
                .ok_or_else(AuthError::internal)?;
        return Ok(Json(refreshed.to_json()).into_response());
    }
    let invitation = repo_org::insert_invitation(
        &state.pool,
        &formats::generate_id(32),
        &org_id,
        &email,
        &body.role,
        expires,
        &user.id,
        now,
    )
    .await?;
    Ok(Json(invitation.to_json()).into_response())
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct InvitationIdBody {
    invitation_id: String,
}

/// Load invitation + verify it is pending and addressed to caller.
async fn pending_for_caller(
    state: &AuthState,
    headers: &HeaderMap,
    invitation_id: &str,
) -> AuthResult<(
    crate::model::SessionRow,
    crate::model::UserRow,
    repo_org::InvitationRow,
)> {
    let (session, user) = service::require_session(state, &cookie_header(headers)).await?;
    let invitation = repo_org::invitation_by_id(&state.pool, invitation_id)
        .await?
        .ok_or_else(|| AuthError::not_found("INVITATION_NOT_FOUND", "Invitation not found"))?;
    if invitation.email.to_lowercase() != user.email.to_lowercase() {
        return Err(AuthError::forbidden(
            "YOU_ARE_NOT_THE_RECIPIENT_OF_THIS_INVITATION",
            "You are not the recipient of this invitation",
        ));
    }
    if invitation.status != "pending" {
        return Err(AuthError::bad_request(
            "INVITATION_NOT_PENDING",
            "Invitation is not pending",
        ));
    }
    if invitation.expires_at <= OffsetDateTime::now_utc() {
        return Err(AuthError::bad_request(
            "INVITATION_EXPIRED",
            "Invitation has expired",
        ));
    }
    Ok((session, user, invitation))
}

/// POST /organization/accept-invitation — recipient only, pending,
/// unexpired (48 h), membershipLimit re-checked; sets active org.
pub(crate) async fn org_accept_invitation(
    State(state): State<AuthState>,
    headers: HeaderMap,
    Json(body): Json<InvitationIdBody>,
) -> AuthResult<Response> {
    rate_check(&state, &headers, "/organization/accept-invitation")?;
    let (session, user, invitation) =
        pending_for_caller(&state, &headers, &body.invitation_id).await?;
    if repo_org::member_of(&state.pool, &invitation.organization_id, &user.id)
        .await?
        .is_some()
    {
        return Err(AuthError::bad_request(
            "USER_IS_ALREADY_A_MEMBER_OF_THIS_ORGANIZATION",
            "User is already a member of this organization",
        ));
    }
    check_membership_limit(&state, &invitation.organization_id).await?;
    let now = OffsetDateTime::now_utc();
    let member = repo_org::insert_member(
        &state.pool,
        &formats::generate_id(32),
        &invitation.organization_id,
        &user.id,
        &invitation.role,
        now,
    )
    .await?;
    let accepted = repo_org::set_invitation_status(&state.pool, &invitation.id, "accepted")
        .await?
        .ok_or_else(AuthError::internal)?;
    repo::set_active_org(
        &state.pool,
        &session.token,
        Some(&invitation.organization_id),
        now,
    )
    .await?;
    Ok(Json(json!({
        "invitation": accepted.to_json(),
        "member": member.to_json(),
    }))
    .into_response())
}

/// POST /organization/reject-invitation — recipient only.
pub(crate) async fn org_reject_invitation(
    State(state): State<AuthState>,
    headers: HeaderMap,
    Json(body): Json<InvitationIdBody>,
) -> AuthResult<Response> {
    rate_check(&state, &headers, "/organization/reject-invitation")?;
    let (_s, _u, invitation) = pending_for_caller(&state, &headers, &body.invitation_id).await?;
    let rejected = repo_org::set_invitation_status(&state.pool, &invitation.id, "rejected")
        .await?
        .ok_or_else(AuthError::internal)?;
    Ok(Json(rejected.to_json()).into_response())
}

/// POST /organization/cancel-invitation — invitation:cancel in the
/// invitation's org; pending only.
pub(crate) async fn org_cancel_invitation(
    State(state): State<AuthState>,
    headers: HeaderMap,
    Json(body): Json<InvitationIdBody>,
) -> AuthResult<Response> {
    rate_check(&state, &headers, "/organization/cancel-invitation")?;
    let invitation = repo_org::invitation_by_id(&state.pool, &body.invitation_id)
        .await?
        .ok_or_else(|| AuthError::not_found("INVITATION_NOT_FOUND", "Invitation not found"))?;
    let (_s, _u, member, org_id) =
        require_member_resolved(&state, &headers, Some(&invitation.organization_id)).await?;
    require_permission(&state, &org_id, &member, "invitation", "cancel").await?;
    if invitation.status != "pending" {
        return Err(AuthError::bad_request(
            "INVITATION_NOT_PENDING",
            "Invitation is not pending",
        ));
    }
    let canceled = repo_org::set_invitation_status(&state.pool, &invitation.id, "canceled")
        .await?
        .ok_or_else(AuthError::internal)?;
    Ok(Json(canceled.to_json()).into_response())
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ListInvitationsQuery {
    organization_id: Option<String>,
}

/// GET /organization/list-invitations — member gate.
pub(crate) async fn org_list_invitations(
    State(state): State<AuthState>,
    headers: HeaderMap,
    Query(q): Query<ListInvitationsQuery>,
) -> AuthResult<Response> {
    rate_check(&state, &headers, "/organization/list-invitations")?;
    let (_s, _u, _m, org_id) =
        require_member_resolved(&state, &headers, q.organization_id.as_deref()).await?;
    let invitations = repo_org::list_invitations(&state.pool, &org_id).await?;
    Ok(Json(Value::Array(
        invitations.iter().map(|i| i.to_json()).collect(),
    ))
    .into_response())
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct CreateRole {
    organization_id: Option<String>,
    role: String,
    permission: Value,
}

/// POST /organization/create-role — ac:create (dynamicAccessControl).
/// Static names and duplicates refuse; permission validated against
/// defaultStatements.
pub(crate) async fn org_create_role(
    State(state): State<AuthState>,
    headers: HeaderMap,
    Json(body): Json<CreateRole>,
) -> AuthResult<Response> {
    rate_check(&state, &headers, "/organization/create-role")?;
    let (_s, _u, member, org_id) =
        require_member_resolved(&state, &headers, body.organization_id.as_deref()).await?;
    require_permission(&state, &org_id, &member, "ac", "create").await?;
    let permission = org_access::validate_permission_map(&body.permission)
        .map_err(|m| AuthError::bad_request("INVALID_PERMISSION", m))?;
    if org_access::is_static_role(&body.role)
        || repo_org::org_role_by_name(&state.pool, &org_id, &body.role)
            .await?
            .is_some()
    {
        return Err(AuthError::bad_request(
            "ROLE_ALREADY_EXISTS",
            "Role already exists",
        ));
    }
    let role = repo_org::insert_org_role(
        &state.pool,
        &formats::generate_id(32),
        &org_id,
        &body.role,
        &permission,
        OffsetDateTime::now_utc(),
    )
    .await?;
    Ok(Json(role.to_json()).into_response())
}

/// GET /organization/list-roles — ac:read (staff hold it).
pub(crate) async fn org_list_roles(
    State(state): State<AuthState>,
    headers: HeaderMap,
    Query(q): Query<ListInvitationsQuery>,
) -> AuthResult<Response> {
    rate_check(&state, &headers, "/organization/list-roles")?;
    let (_s, _u, member, org_id) =
        require_member_resolved(&state, &headers, q.organization_id.as_deref()).await?;
    require_permission(&state, &org_id, &member, "ac", "read").await?;
    let roles = repo_org::list_org_roles(&state.pool, &org_id).await?;
    Ok(Json(Value::Array(roles.iter().map(|r| r.to_json()).collect())).into_response())
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct UpdateRole {
    organization_id: Option<String>,
    role_id: Option<String>,
    role_name: Option<String>,
    data: UpdateRoleData,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct UpdateRoleData {
    role: Option<String>,
    permission: Option<Value>,
}

/// POST /organization/update-role — ac:update, by roleId (roleName
/// accepted as fallback identifier).
pub(crate) async fn org_update_role(
    State(state): State<AuthState>,
    headers: HeaderMap,
    Json(body): Json<UpdateRole>,
) -> AuthResult<Response> {
    rate_check(&state, &headers, "/organization/update-role")?;
    let (_s, _u, member, org_id) =
        require_member_resolved(&state, &headers, body.organization_id.as_deref()).await?;
    require_permission(&state, &org_id, &member, "ac", "update").await?;
    let existing = match (&body.role_id, &body.role_name) {
        (Some(id), _) => repo_org::org_role_by_id(&state.pool, &org_id, id).await?,
        (None, Some(name)) => repo_org::org_role_by_name(&state.pool, &org_id, name).await?,
        (None, None) => None,
    }
    .ok_or_else(|| AuthError::not_found("ROLE_NOT_FOUND", "Role not found"))?;
    if let Some(new_name) = &body.data.role
        && new_name != &existing.role
        && (org_access::is_static_role(new_name)
            || repo_org::org_role_by_name(&state.pool, &org_id, new_name)
                .await?
                .is_some())
    {
        return Err(AuthError::bad_request(
            "ROLE_ALREADY_EXISTS",
            "Role already exists",
        ));
    }
    let permission = match &body.data.permission {
        Some(v) => Some(
            org_access::validate_permission_map(v)
                .map_err(|m| AuthError::bad_request("INVALID_PERMISSION", m))?,
        ),
        None => None,
    };
    let updated = repo_org::update_org_role(
        &state.pool,
        &org_id,
        &existing.id,
        body.data.role.as_deref(),
        permission.as_deref(),
        OffsetDateTime::now_utc(),
    )
    .await?
    .ok_or_else(|| AuthError::not_found("ROLE_NOT_FOUND", "Role not found"))?;
    Ok(Json(updated.to_json()).into_response())
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct DeleteRole {
    organization_id: Option<String>,
    role_id: Option<String>,
    role_name: Option<String>,
}

/// POST /organization/delete-role — ac:delete, by roleId/roleName.
pub(crate) async fn org_delete_role(
    State(state): State<AuthState>,
    headers: HeaderMap,
    Json(body): Json<DeleteRole>,
) -> AuthResult<Response> {
    rate_check(&state, &headers, "/organization/delete-role")?;
    let (_s, _u, member, org_id) =
        require_member_resolved(&state, &headers, body.organization_id.as_deref()).await?;
    require_permission(&state, &org_id, &member, "ac", "delete").await?;
    let existing = match (&body.role_id, &body.role_name) {
        (Some(id), _) => repo_org::org_role_by_id(&state.pool, &org_id, id).await?,
        (None, Some(name)) => repo_org::org_role_by_name(&state.pool, &org_id, name).await?,
        (None, None) => None,
    }
    .ok_or_else(|| AuthError::not_found("ROLE_NOT_FOUND", "Role not found"))?;
    repo_org::delete_org_role(&state.pool, &org_id, &existing.id).await?;
    Ok(Json(json!({ "success": true })).into_response())
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct HasPermission {
    organization_id: Option<String>,
    permissions: Option<Value>,
    permission: Option<Value>,
}

/// POST /organization/has-permission — every requested
/// resource:action must hold across static+dynamic roles.
/// BA shape: `{success, error}`.
pub(crate) async fn org_has_permission(
    State(state): State<AuthState>,
    headers: HeaderMap,
    Json(body): Json<HasPermission>,
) -> AuthResult<Response> {
    rate_check(&state, &headers, "/organization/has-permission")?;
    let (_s, _u, member, org_id) =
        require_member_resolved(&state, &headers, body.organization_id.as_deref()).await?;
    let requested = body.permissions.or(body.permission).unwrap_or(json!({}));
    let Some(map) = requested.as_object() else {
        return Err(AuthError::bad_request(
            "INVALID_PERMISSION",
            "permissions must be an object",
        ));
    };
    let mut success = true;
    for (resource, actions) in map {
        let Some(actions) = actions.as_array() else {
            success = false;
            continue;
        };
        for action in actions {
            let Some(action) = action.as_str() else {
                success = false;
                continue;
            };
            if !member_has_permission(&state, &org_id, &member.role, resource, action).await? {
                success = false;
            }
        }
    }
    Ok(Json(json!({ "success": success, "error": Value::Null })).into_response())
}
