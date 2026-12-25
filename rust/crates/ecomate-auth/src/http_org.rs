//! Organization write endpoints (BA organization plugin parity,
//! AUTH-DESIGN §5). Invitations/dynamic-roles live in
//! `http_org_invite.rs`; access matrix in `org_access.rs`.
//!
//! Error codes/messages follow BA defaults where known; unpinned
//! catalogue entries are provisional pending the Node golden corpus
//! (same labelling posture as errors.rs).

use axum::Json;
use axum::extract::{Query, State};
use axum::http::HeaderMap;
use axum::response::{IntoResponse, Response};
use serde::Deserialize;
use serde_json::{Value, json};

use crate::errors::{AuthError, AuthResult};
use crate::http::{cookie_header, rate_check};
use crate::model::{MemberRow, SessionRow, UserRow};
use crate::org_access;
use crate::repo_org;
use crate::service::{self, AuthState};

/// Resolve target org: explicit id, else session active org.
pub(crate) fn resolve_org(explicit: Option<&str>, session: &SessionRow) -> AuthResult<String> {
    explicit
        .map(str::to_string)
        .or_else(|| session.active_organization_id.clone())
        .ok_or_else(|| AuthError::bad_request("NO_ACTIVE_ORGANIZATION", "No active organization"))
}

/// Session first, then resolve org, then membership. Needed because
/// org resolution may depend on the session's active org.
pub(crate) async fn require_member_resolved(
    state: &AuthState,
    headers: &HeaderMap,
    explicit: Option<&str>,
) -> AuthResult<(SessionRow, UserRow, MemberRow, String)> {
    let (session, user) = service::require_session(state, &cookie_header(headers)).await?;
    let org_id = resolve_org(explicit, &session)?;
    let member = repo_org::member_of(&state.pool, &org_id, &user.id)
        .await?
        .ok_or_else(|| {
            AuthError::forbidden(
                "YOU_ARE_NOT_A_MEMBER_OF_THIS_ORGANIZATION",
                "You are not a member of this organization",
            )
        })?;
    Ok((session, user, member, org_id))
}

/// Permission check across the member's static + dynamic roles.
pub(crate) async fn member_has_permission(
    state: &AuthState,
    org_id: &str,
    member_role: &str,
    resource: &str,
    action: &str,
) -> AuthResult<bool> {
    for role in org_access::role_list(member_role) {
        if org_access::static_has_permission(role, resource, action) {
            return Ok(true);
        }
        if !org_access::is_static_role(role)
            && let Some(dynamic) = repo_org::org_role_by_name(&state.pool, org_id, role).await?
            && org_access::dynamic_has_permission(&dynamic.permission, resource, action)
        {
            return Ok(true);
        }
    }
    Ok(false)
}

/// Gate a handler on one permission (BA hasPermission middleware).
pub(crate) async fn require_permission(
    state: &AuthState,
    org_id: &str,
    member: &MemberRow,
    resource: &str,
    action: &str,
) -> AuthResult<()> {
    if member_has_permission(state, org_id, &member.role, resource, action).await? {
        Ok(())
    } else {
        Err(AuthError::forbidden(
            "YOU_ARE_NOT_ALLOWED_TO_PERFORM_THIS_ACTION",
            "You are not allowed to perform this action",
        ))
    }
}

/// A role name is assignable iff static or a dynamic row in the org.
pub(crate) async fn role_exists(state: &AuthState, org_id: &str, role: &str) -> AuthResult<bool> {
    if org_access::is_static_role(role) {
        return Ok(true);
    }
    Ok(repo_org::org_role_by_name(&state.pool, org_id, role)
        .await?
        .is_some())
}

/// Validate every role in a (possibly comma-separated) role value.
pub(crate) async fn validate_assignable_role(
    state: &AuthState,
    org_id: &str,
    role: &str,
) -> AuthResult<()> {
    let roles = org_access::role_list(role);
    if roles.is_empty() {
        return Err(AuthError::bad_request("INVALID_ROLE", "Invalid role"));
    }
    for r in roles {
        if !role_exists(state, org_id, r).await? {
            return Err(AuthError::bad_request(
                "INVALID_ROLE",
                format!("Role {r} does not exist"),
            ));
        }
    }
    Ok(())
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct CreateOrg {
    #[allow(dead_code)]
    name: Option<String>,
    #[allow(dead_code)]
    slug: Option<String>,
}

/// POST /organization/create — `allowUserToCreateOrganization:
/// false` parity: authenticated users are always refused; orgs are
/// provisioned internally (`creatorRole: owner` applies there).
/// Unauthenticated still 401s first (session middleware order).
pub(crate) async fn org_create(
    State(state): State<AuthState>,
    headers: HeaderMap,
    Json(_body): Json<CreateOrg>,
) -> AuthResult<Response> {
    rate_check(&state, &headers, "/organization/create")?;
    let _ = service::require_session(&state, &cookie_header(&headers)).await?;
    Err(AuthError::forbidden(
        "YOU_ARE_NOT_ALLOWED_TO_CREATE_A_NEW_ORGANIZATION",
        "You are not allowed to create a new organization",
    ))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct UpdateOrg {
    organization_id: Option<String>,
    data: UpdateOrgData,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct UpdateOrgData {
    name: Option<String>,
    slug: Option<String>,
    logo: Option<Option<String>>,
    metadata: Option<Value>,
}

/// POST /organization/update — organization:update (owner/admin).
pub(crate) async fn org_update(
    State(state): State<AuthState>,
    headers: HeaderMap,
    Json(body): Json<UpdateOrg>,
) -> AuthResult<Response> {
    rate_check(&state, &headers, "/organization/update")?;
    let (_s, _u, member, org_id) =
        require_member_resolved(&state, &headers, body.organization_id.as_deref()).await?;
    require_permission(&state, &org_id, &member, "organization", "update").await?;
    if let Some(slug) = &body.data.slug
        && let Some(existing) = repo_org::org_by_slug(&state.pool, slug).await?
        && existing.id != org_id
    {
        return Err(AuthError::bad_request(
            "ORGANIZATION_SLUG_ALREADY_TAKEN",
            "Organization slug already taken",
        ));
    }
    // metadata: Value -> JSON text column; explicit null clears.
    // `mfaPolicy` is server-owned (tenant-policy mirror): strip
    // any client-supplied value and preserve the mirrored one,
    // so the BA org API can never forge or erase MFA policy.
    let metadata: Option<Option<String>> = match body.data.metadata.as_ref() {
        None => None,
        Some(v) => {
            let existing = crate::repo::org_by_id(&state.pool, &org_id).await?;
            let mirrored = existing
                .as_ref()
                .and_then(|o| o.metadata.as_deref())
                .and_then(|raw| serde_json::from_str::<Value>(raw).ok())
                .and_then(|root| root.get("mfaPolicy").cloned());
            let mut root = if v.is_null() { json!({}) } else { v.clone() };
            if let Some(map) = root.as_object_mut() {
                map.remove("mfaPolicy");
                if let Some(mirror) = mirrored {
                    map.insert("mfaPolicy".into(), mirror);
                }
                Some(if map.is_empty() && v.is_null() {
                    None
                } else {
                    Some(root.to_string())
                })
            } else {
                Some(Some(v.to_string()))
            }
        }
    };
    let org = repo_org::update_org(
        &state.pool,
        &org_id,
        body.data.name.as_deref(),
        body.data.slug.as_deref(),
        body.data.logo.as_ref().map(|l| l.as_deref()),
        metadata.as_ref().map(|m| m.as_deref()),
    )
    .await?
    .ok_or_else(|| AuthError::not_found("ORGANIZATION_NOT_FOUND", "Organization not found"))?;
    Ok(Json(org.to_json()).into_response())
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct OrgIdBody {
    pub(crate) organization_id: Option<String>,
}

/// POST /organization/delete — organization:delete (owner only;
/// adminAc lacks it, staff have nothing).
pub(crate) async fn org_delete(
    State(state): State<AuthState>,
    headers: HeaderMap,
    Json(body): Json<OrgIdBody>,
) -> AuthResult<Response> {
    rate_check(&state, &headers, "/organization/delete")?;
    let (_s, _u, member, org_id) =
        require_member_resolved(&state, &headers, body.organization_id.as_deref()).await?;
    require_permission(&state, &org_id, &member, "organization", "delete").await?;
    repo_org::delete_org(&state.pool, &org_id).await?;
    Ok(Json(json!({
        "success": true,
        "message": "Organization deleted successfully",
    }))
    .into_response())
}

#[derive(Deserialize)]
pub(crate) struct CheckSlug {
    slug: String,
}

/// POST /organization/check-slug — {status:true} or slug-taken error.
pub(crate) async fn org_check_slug(
    State(state): State<AuthState>,
    headers: HeaderMap,
    Json(body): Json<CheckSlug>,
) -> AuthResult<Response> {
    rate_check(&state, &headers, "/organization/check-slug")?;
    let _ = service::require_session(&state, &cookie_header(&headers)).await?;
    if repo_org::org_by_slug(&state.pool, &body.slug)
        .await?
        .is_some()
    {
        return Err(AuthError::bad_request(
            "SLUG_IS_TAKEN",
            "Slug is already taken. Please try another.",
        ));
    }
    Ok(Json(json!({ "status": true })).into_response())
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct RemoveMember {
    member_id_or_email: String,
    organization_id: Option<String>,
}

/// POST /organization/remove-member — member:delete. Owner can only
/// be removed by an owner, and never the last owner.
pub(crate) async fn org_remove_member(
    State(state): State<AuthState>,
    headers: HeaderMap,
    Json(body): Json<RemoveMember>,
) -> AuthResult<Response> {
    rate_check(&state, &headers, "/organization/remove-member")?;
    let (_s, _u, member, org_id) =
        require_member_resolved(&state, &headers, body.organization_id.as_deref()).await?;
    require_permission(&state, &org_id, &member, "member", "delete").await?;
    let target = match repo_org::member_by_id(&state.pool, &org_id, &body.member_id_or_email)
        .await?
    {
        Some(m) => Some(m),
        None => repo_org::member_by_email(&state.pool, &org_id, &body.member_id_or_email).await?,
    }
    .ok_or_else(|| AuthError::not_found("MEMBER_NOT_FOUND", "Member not found"))?;
    if org_access::is_owner(&target.role) {
        if !org_access::is_owner(&member.role) {
            return Err(AuthError::forbidden(
                "YOU_CANNOT_REMOVE_THE_OWNER",
                "You cannot remove the owner of the organization",
            ));
        }
        if repo_org::count_owners(&state.pool, &org_id).await? <= 1 {
            return Err(AuthError::bad_request(
                "YOU_CANNOT_REMOVE_THE_LAST_OWNER",
                "You cannot remove the last owner of the organization",
            ));
        }
    }
    repo_org::delete_member(&state.pool, &org_id, &target).await?;
    Ok(Json(target.to_json()).into_response())
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct UpdateMemberRole {
    member_id: String,
    role: String,
    organization_id: Option<String>,
}

/// POST /organization/update-member-role — member:update. Only an
/// owner may touch an owner's role or grant owner; last owner
/// cannot be demoted.
pub(crate) async fn org_update_member_role(
    State(state): State<AuthState>,
    headers: HeaderMap,
    Json(body): Json<UpdateMemberRole>,
) -> AuthResult<Response> {
    rate_check(&state, &headers, "/organization/update-member-role")?;
    let (_s, _u, member, org_id) =
        require_member_resolved(&state, &headers, body.organization_id.as_deref()).await?;
    require_permission(&state, &org_id, &member, "member", "update").await?;
    validate_assignable_role(&state, &org_id, &body.role).await?;
    let target = repo_org::member_by_id(&state.pool, &org_id, &body.member_id)
        .await?
        .ok_or_else(|| AuthError::not_found("MEMBER_NOT_FOUND", "Member not found"))?;
    let actor_owner = org_access::is_owner(&member.role);
    if (org_access::is_owner(&target.role) || org_access::is_owner(&body.role)) && !actor_owner {
        return Err(AuthError::forbidden(
            "YOU_ARE_NOT_ALLOWED_TO_UPDATE_THE_OWNER_ROLE",
            "You are not allowed to update the owner role",
        ));
    }
    if org_access::is_owner(&target.role)
        && !org_access::is_owner(&body.role)
        && repo_org::count_owners(&state.pool, &org_id).await? <= 1
    {
        return Err(AuthError::bad_request(
            "YOU_CANNOT_DEMOTE_THE_LAST_OWNER",
            "You cannot demote the last owner of the organization",
        ));
    }
    let updated = repo_org::update_member_role(&state.pool, &org_id, &body.member_id, &body.role)
        .await?
        .ok_or_else(|| AuthError::not_found("MEMBER_NOT_FOUND", "Member not found"))?;
    Ok(Json(updated.to_json()).into_response())
}

/// POST /organization/leave — any member; sole owner cannot leave.
pub(crate) async fn org_leave(
    State(state): State<AuthState>,
    headers: HeaderMap,
    Json(body): Json<OrgIdBody>,
) -> AuthResult<Response> {
    rate_check(&state, &headers, "/organization/leave")?;
    let (_s, _u, member, org_id) =
        require_member_resolved(&state, &headers, body.organization_id.as_deref()).await?;
    if org_access::is_owner(&member.role)
        && repo_org::count_owners(&state.pool, &org_id).await? <= 1
    {
        return Err(AuthError::bad_request(
            "YOU_CANNOT_LEAVE_THE_ORGANIZATION_AS_THE_ONLY_OWNER",
            "You cannot leave the organization as the only owner",
        ));
    }
    repo_org::delete_member(&state.pool, &org_id, &member).await?;
    Ok(Json(json!({
        "success": true,
        "message": "You have left the organization successfully",
    }))
    .into_response())
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ListMembersQuery {
    organization_id: Option<String>,
    limit: Option<i64>,
    offset: Option<i64>,
}

/// GET /organization/list-members — member gate, {members,total}.
pub(crate) async fn org_list_members(
    State(state): State<AuthState>,
    headers: HeaderMap,
    Query(q): Query<ListMembersQuery>,
) -> AuthResult<Response> {
    rate_check(&state, &headers, "/organization/list-members")?;
    let (_s, _u, _m, org_id) =
        require_member_resolved(&state, &headers, q.organization_id.as_deref()).await?;
    let limit = q.limit.unwrap_or(100).clamp(1, 1000);
    let offset = q.offset.unwrap_or(0).max(0);
    let members = repo_org::list_members_page(&state.pool, &org_id, limit, offset).await?;
    let total = repo_org::count_members(&state.pool, &org_id).await?;
    Ok(Json(json!({ "members": members, "total": total })).into_response())
}

/// GET /organization/get-active-member — member of active org.
pub(crate) async fn org_get_active_member(
    State(state): State<AuthState>,
    headers: HeaderMap,
) -> AuthResult<Response> {
    rate_check(&state, &headers, "/organization/get-active-member")?;
    let (session, user) = service::require_session(&state, &cookie_header(&headers)).await?;
    let org_id = resolve_org(None, &session)?;
    let member = repo_org::member_of(&state.pool, &org_id, &user.id)
        .await?
        .ok_or_else(|| {
            AuthError::forbidden(
                "YOU_ARE_NOT_A_MEMBER_OF_THIS_ORGANIZATION",
                "You are not a member of this organization",
            )
        })?;
    let mut body = member.to_json();
    if let Some(obj) = body.as_object_mut() {
        obj.insert(
            "user".into(),
            json!({
                "id": user.id, "name": user.name,
                "email": user.email, "image": user.image,
            }),
        );
    }
    Ok(Json(body).into_response())
}
