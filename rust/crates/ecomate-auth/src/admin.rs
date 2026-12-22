//! Admin plugin endpoints (wave 27 lane B): list-users, get-user,
//! set-role, ban-user, unban-user, impersonate-user,
//! stop-impersonating, remove-user, list-user-sessions,
//! revoke-user-session, revoke-user-sessions, set-user-password,
//! create-user, update-user, has-permission.
//!
//! Evidence: BA 1.7.30 dist `plugins/admin/{routes,admin,
//! has-permission,error-codes}.mjs`, `plugins/access/access.mjs`;
//! EcoMate auth-options: roles `{operator: user:[impersonate],
//! user: []}`, `adminRoles: ['operator']`, `defaultRole: 'user'`,
//! adminUserIds NEVER set, impersonationSessionDuration =
//! IMPERSONATION_TTL_SECONDS (900 default). The `admin` role is
//! deliberately undefined — a user row with role "admin"
//! authorizes nothing (fail-closed).
//!
//! HTTP exposure parity: Node `server.ts` edge-blocks raw
//! `/admin/*` with 404 `{error:"not_found"}` except POST
//! `/admin/stop-impersonating` (Q7); the rest of the plugin power
//! is in-process only (`auth.api.*`). `http_admin.rs` replicates
//! that gate; these service fns are the in-process equivalents.

use std::collections::BTreeMap;

use serde_json::{Value, json};
use time::{Duration, OffsetDateTime};

use crate::errors::{AuthError, AuthResult};
use crate::model::UserRow;
use crate::repo::{self, UserWhere};
use crate::service::AuthState;

pub use crate::admin_session::{
    impersonate_user, list_user_sessions, remove_user, revoke_user_session, revoke_user_sessions,
    set_user_password, stop_impersonating,
};
pub use crate::admin_users::{create_user, update_user, user_has_permission};

/// Roles defined in the EcoMate admin access map. `admin` is
/// absent on purpose (fail-closed).
pub const DEFINED_ROLES: [&str; 2] = ["operator", "user"];
/// `adminRoles` option (impersonate-admins target check).
pub const ADMIN_ROLES: [&str; 1] = ["operator"];
/// `defaultRole` option.
pub const DEFAULT_ROLE: &str = "user";

/// Granted actions for one defined role (`None` = role not in the
/// map, authorizes nothing). Operator holds ONLY
/// `user:impersonate`; user holds nothing.
fn role_grants(role: &str) -> Option<&'static [(&'static str, &'static [&'static str])]> {
    match role {
        "operator" => Some(&[("user", &["impersonate"]), ("session", &[])]),
        "user" => Some(&[("user", &[]), ("session", &[])]),
        _ => None,
    }
}

/// BA `hasPermission` (has-permission.mjs) under EcoMate options:
/// adminUserIds unset (no id bypass); role string comma-split
/// (no trim), falling back to defaultRole when empty/null; any
/// one role authorizing the whole request wins. Authorize
/// semantics (access.mjs, AND connector): every requested
/// resource must be known to the role and every requested action
/// granted; an empty action list or empty request never succeeds.
pub fn has_permission(role: Option<&str>, permissions: &BTreeMap<String, Vec<String>>) -> bool {
    let role = role.filter(|r| !r.is_empty()).unwrap_or(DEFAULT_ROLE);
    role.split(',').any(|one| {
        let Some(grants) = role_grants(one) else {
            return false;
        };
        let mut any_authorized = false;
        for (resource, actions) in permissions {
            let Some((_, allowed)) = grants.iter().find(|(r, _)| r == resource) else {
                return false; // unknown resource, AND connector
            };
            if actions.is_empty() || !actions.iter().all(|a| allowed.contains(&a.as_str())) {
                return false;
            }
            any_authorized = true;
        }
        any_authorized
    })
}

pub(crate) fn require(
    actor: &UserRow,
    resource: &str,
    action: &str,
    code: &'static str,
    msg: &str,
) -> AuthResult<()> {
    let mut permissions = BTreeMap::new();
    permissions.insert(resource.to_string(), vec![action.to_string()]);
    if has_permission(actor.role.as_deref(), &permissions) {
        Ok(())
    } else {
        Err(AuthError::forbidden(code, msg.to_string()))
    }
}

pub(crate) fn user_not_found() -> AuthError {
    AuthError::not_found("USER_NOT_FOUND", "User not found")
}

pub(crate) async fn target_user(state: &AuthState, user_id: &str) -> AuthResult<UserRow> {
    repo::user_by_id(&state.pool, user_id)
        .await?
        .ok_or_else(user_not_found)
}

/// Validate requested role(s) against the defined map
/// (set-role / create-user / update-user): non-string →
/// INVALID_ROLE_TYPE, undefined → YOU_ARE_NOT_ALLOWED_TO_SET_
/// NON_EXISTENT_VALUE. Returns the comma-joined storage form.
pub(crate) fn parse_roles_value(value: &Value) -> AuthResult<String> {
    let items: Vec<&Value> = match value {
        Value::Array(list) => list.iter().collect(),
        other => vec![other],
    };
    let mut roles = Vec::new();
    for item in items {
        let Some(role) = item.as_str() else {
            return Err(AuthError::bad_request(
                "INVALID_ROLE_TYPE",
                "Invalid role type",
            ));
        };
        if !DEFINED_ROLES.contains(&role) {
            return Err(AuthError::bad_request(
                "YOU_ARE_NOT_ALLOWED_TO_SET_NON_EXISTENT_VALUE",
                "You are not allowed to set a non-existent role value",
            ));
        }
        roles.push(role.to_string());
    }
    Ok(roles.join(","))
}

/// POST /admin/set-role → `{user}`.
pub async fn set_role(
    state: &AuthState,
    actor: &UserRow,
    user_id: &str,
    role: &Value,
) -> AuthResult<Value> {
    require(
        actor,
        "user",
        "set-role",
        "YOU_ARE_NOT_ALLOWED_TO_CHANGE_USERS_ROLE",
        "You are not allowed to change users role",
    )?;
    let joined = parse_roles_value(role)?;
    target_user(state, user_id).await?;
    let updated = repo::update_user_role(&state.pool, user_id, &joined, OffsetDateTime::now_utc())
        .await?
        .ok_or_else(user_not_found)?;
    Ok(json!({ "user": updated.to_json() }))
}

/// GET /admin/get-user?id= → user object directly (BA shape).
pub async fn get_user(state: &AuthState, actor: &UserRow, id: &str) -> AuthResult<Value> {
    require(
        actor,
        "user",
        "get",
        "YOU_ARE_NOT_ALLOWED_TO_GET_USER",
        "You are not allowed to get user",
    )?;
    Ok(target_user(state, id).await?.to_json())
}

/// List-users query (BA listUsersQuerySchema).
#[derive(Debug, Default)]
pub struct ListUsersQuery {
    /// searchValue
    pub search_value: Option<String>,
    /// searchField (email|name, default email)
    pub search_field: Option<String>,
    /// searchOperator (contains|starts_with|ends_with)
    pub search_operator: Option<String>,
    /// limit
    pub limit: Option<i64>,
    /// offset
    pub offset: Option<i64>,
    /// sortBy
    pub sort_by: Option<String>,
    /// sortDirection asc|desc
    pub sort_desc: bool,
    /// filterField (default email)
    pub filter_field: Option<String>,
    /// filterValue
    pub filter_value: Option<Value>,
    /// filterOperator (default eq)
    pub filter_operator: Option<String>,
}

/// GET /admin/list-users → `{users,total,limit?,offset?}`; adapter
/// failure (unknown field/operator) → `{users:[],total:0}` (BA
/// try/catch), never a 500.
pub async fn list_users(
    state: &AuthState,
    actor: &UserRow,
    query: &ListUsersQuery,
) -> AuthResult<Value> {
    require(
        actor,
        "user",
        "list",
        "YOU_ARE_NOT_ALLOWED_TO_LIST_USERS",
        "You are not allowed to list users",
    )?;
    let mut clauses = Vec::new();
    if let Some(value) = &query.search_value {
        clauses.push(UserWhere {
            field: query.search_field.clone().unwrap_or_else(|| "email".into()),
            operator: query
                .search_operator
                .clone()
                .unwrap_or_else(|| "contains".into()),
            value: Value::String(value.clone()),
        });
    }
    if let Some(value) = &query.filter_value {
        clauses.push(UserWhere {
            field: query.filter_field.clone().unwrap_or_else(|| "email".into()),
            operator: query.filter_operator.clone().unwrap_or_else(|| "eq".into()),
            value: value.clone(),
        });
    }
    let users = repo::list_users(
        &state.pool,
        query.limit,
        query.offset,
        query.sort_by.as_deref(),
        query.sort_desc,
        &clauses,
    )
    .await;
    let total = repo::count_users(&state.pool, &clauses).await;
    match (users, total) {
        (Ok(Some(users)), Ok(Some(total))) => {
            let mut body = json!({
                "users": users.iter().map(UserRow::to_json).collect::<Vec<_>>(),
                "total": total,
            });
            if let Some(obj) = body.as_object_mut() {
                if let Some(limit) = query.limit {
                    obj.insert("limit".into(), json!(limit));
                }
                if let Some(offset) = query.offset {
                    obj.insert("offset".into(), json!(offset));
                }
            }
            Ok(body)
        }
        _ => Ok(json!({ "users": [], "total": 0 })),
    }
}

/// POST /admin/ban-user → `{user}`; sessions revoked. Defaults:
/// banReason "No reason", no expiry (EcoMate sets neither
/// defaultBanReason nor defaultBanExpiresIn).
pub async fn ban_user(
    state: &AuthState,
    actor: &UserRow,
    user_id: &str,
    ban_reason: Option<&str>,
    ban_expires_in: Option<i64>,
) -> AuthResult<Value> {
    require(
        actor,
        "user",
        "ban",
        "YOU_ARE_NOT_ALLOWED_TO_BAN_USERS",
        "You are not allowed to ban users",
    )?;
    target_user(state, user_id).await?;
    if user_id == actor.id {
        return Err(AuthError::bad_request(
            "YOU_CANNOT_BAN_YOURSELF",
            "You cannot ban yourself",
        ));
    }
    let now = OffsetDateTime::now_utc();
    let expires = ban_expires_in
        .filter(|secs| *secs != 0)
        .map(|secs| now + Duration::seconds(secs));
    let updated = repo::update_user_ban(
        &state.pool,
        user_id,
        true,
        Some(ban_reason.filter(|r| !r.is_empty()).unwrap_or("No reason")),
        expires,
        now,
    )
    .await?
    .ok_or_else(user_not_found)?;
    repo::delete_user_sessions(&state.pool, user_id).await?;
    Ok(json!({ "user": updated.to_json() }))
}

/// POST /admin/unban-user → `{user}`.
pub async fn unban_user(state: &AuthState, actor: &UserRow, user_id: &str) -> AuthResult<Value> {
    require(
        actor,
        "user",
        "ban",
        "YOU_ARE_NOT_ALLOWED_TO_BAN_USERS",
        "You are not allowed to ban users",
    )?;
    target_user(state, user_id).await?;
    let updated = repo::update_user_ban(
        &state.pool,
        user_id,
        false,
        None,
        None,
        OffsetDateTime::now_utc(),
    )
    .await?
    .ok_or_else(user_not_found)?;
    Ok(json!({ "user": updated.to_json() }))
}

#[cfg(test)]
#[allow(clippy::panic, clippy::expect_used, clippy::unwrap_used)]
mod tests {
    use super::*;

    fn perms(resource: &str, actions: &[&str]) -> BTreeMap<String, Vec<String>> {
        let mut map = BTreeMap::new();
        map.insert(
            resource.to_string(),
            actions.iter().map(|a| a.to_string()).collect(),
        );
        map
    }

    #[test]
    fn operator_only_impersonate() {
        assert!(has_permission(
            Some("operator"),
            &perms("user", &["impersonate"])
        ));
        for action in [
            "create",
            "list",
            "set-role",
            "ban",
            "delete",
            "set-password",
            "get",
            "update",
            "impersonate-admins",
            "set-email",
            "set-phone",
        ] {
            assert!(
                !has_permission(Some("operator"), &perms("user", &[action])),
                "{action}"
            );
        }
        assert!(!has_permission(
            Some("operator"),
            &perms("session", &["list"])
        ));
        assert!(!has_permission(
            Some("operator"),
            &perms("session", &["revoke"])
        ));
    }

    #[test]
    fn user_and_undefined_admin_authorize_nothing() {
        for role in [
            Some("user"),
            Some("admin"),
            Some("superadmin"),
            None,
            Some(""),
        ] {
            assert!(
                !has_permission(role, &perms("user", &["impersonate"])),
                "{role:?}"
            );
            assert!(!has_permission(role, &perms("user", &["list"])), "{role:?}");
        }
    }

    #[test]
    fn multi_role_and_authorize_semantics() {
        assert!(has_permission(
            Some("user,operator"),
            &perms("user", &["impersonate"])
        ));
        // No trim in hasPermission split: " operator" is undefined.
        assert!(!has_permission(
            Some("user, operator"),
            &perms("user", &["impersonate"])
        ));
        // AND: one ungranted action fails the whole request.
        assert!(!has_permission(
            Some("operator"),
            &perms("user", &["impersonate", "ban"])
        ));
        // Empty actions / empty request / unknown resource fail.
        assert!(!has_permission(Some("operator"), &perms("user", &[])));
        assert!(!has_permission(Some("operator"), &BTreeMap::new()));
        assert!(!has_permission(
            Some("operator"),
            &perms("organization", &["list"])
        ));
    }

    #[test]
    fn role_value_validation() {
        assert_eq!(parse_roles_value(&json!("operator")).unwrap(), "operator");
        assert_eq!(
            parse_roles_value(&json!(["operator", "user"])).unwrap(),
            "operator,user"
        );
        // "admin" is not a defined role: cannot be set either.
        assert_eq!(
            parse_roles_value(&json!("admin")).unwrap_err().code,
            "YOU_ARE_NOT_ALLOWED_TO_SET_NON_EXISTENT_VALUE"
        );
        assert_eq!(
            parse_roles_value(&json!(42)).unwrap_err().code,
            "INVALID_ROLE_TYPE"
        );
    }
}
