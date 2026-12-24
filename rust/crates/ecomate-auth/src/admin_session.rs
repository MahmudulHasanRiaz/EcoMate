//! Admin plugin session legs (wave 27 lane B): impersonate-user,
//! stop-impersonating, remove-user, list-user-sessions,
//! revoke-user-session(s), set-user-password. Permission matrix +
//! user CRUD live in `admin.rs`; evidence there.

use axum::http::StatusCode;
use serde_json::{Value, json};
use time::OffsetDateTime;

use crate::admin::{ADMIN_ROLES, DEFAULT_ROLE, require, target_user};
use crate::cookies;
use crate::errors::{AuthError, AuthResult};
use crate::model::{SessionRow, UserRow};
use crate::repo;
use crate::service::{
    AuthState, SessionOverrides, SignInOutcome, create_session_with_overrides,
    hash_password_bounded,
};

/// POST /admin/impersonate-user → `{session,user}` + cookies.
/// The one power EcoMate's operator role holds. Target holding an
/// adminRole (`operator`) is refused (YOU_CANNOT_IMPERSONATE_
/// ADMINS; allowImpersonatingAdmins unset, operator lacks
/// user:impersonate-admins). Session TTL = impersonation TTL,
/// impersonatedBy stamped, admin_session cookie carries
/// `{actorToken}:{dontRemember}`.
pub async fn impersonate_user(
    state: &AuthState,
    actor_session: &SessionRow,
    actor: &UserRow,
    user_id: &str,
    cookie_header: &str,
    ip: &str,
    user_agent: Option<&str>,
) -> AuthResult<SignInOutcome> {
    require(
        actor,
        "user",
        "impersonate",
        "YOU_ARE_NOT_ALLOWED_TO_IMPERSONATE_USERS",
        "You are not allowed to impersonate users",
    )?;
    let target = target_user(state, user_id).await?;
    let target_roles = target
        .role
        .as_deref()
        .filter(|r| !r.is_empty())
        .unwrap_or(DEFAULT_ROLE);
    if target_roles
        .split(',')
        .any(|role| ADMIN_ROLES.contains(&role.trim()))
    {
        return Err(AuthError::forbidden(
            "YOU_CANNOT_IMPERSONATE_ADMINS",
            "You cannot impersonate admins",
        ));
    }
    let overrides = SessionOverrides {
        active_organization_id: None,
        impersonated_by: Some(actor.id.clone()),
        expires_secs: Some(state.config.impersonation_ttl_secs),
    };
    // BA createSession(user, dontRememberMe=true, override): the
    // impersonation session itself is a dont-remember session.
    let mut outcome =
        create_session_with_overrides(state, &target, Some(ip), user_agent, false, &overrides)
            .await?;
    let dont_remember = cookies::signed_cookie_value(
        cookie_header,
        "better-auth.dont_remember",
        &state.config.secret,
    )
    .unwrap_or_default();
    // deleteSessionCookie then admin_session + new session cookie:
    // net wire effect is the two Set-Cookies below (session cookie
    // replaced by create_session_with_overrides above).
    outcome.cookies.push(cookies::signed_cookie(
        cookies::ADMIN_SESSION_COOKIE,
        &format!("{}:{dont_remember}", actor_session.token),
        &state.config.secret,
        state.config.impersonation_ttl_secs,
    )?);
    let session = repo::session_by_token(
        &state.pool,
        outcome.body["token"].as_str().unwrap_or_default(),
    )
    .await?
    .ok_or_else(|| AuthError {
        status: StatusCode::INTERNAL_SERVER_ERROR,
        code: "FAILED_TO_CREATE_USER",
        message: "Failed to create user".into(),
        retry_after: None,
    })?;
    outcome.body = json!({ "session": session.to_json(), "user": target.to_json() });
    Ok(outcome)
}

/// POST /admin/stop-impersonating → `{session,user}` + cookies
/// restoring the admin session. The only raw /admin/* endpoint
/// Node exposes over HTTP. Error bodies are BA fromStatus
/// message-only shapes; `code` mirrors the status name here
/// (existing Rust UNAUTHORIZED convention).
pub async fn stop_impersonating(
    state: &AuthState,
    cookie_header: &str,
) -> AuthResult<SignInOutcome> {
    let (session, _user) = crate::service::require_session(state, cookie_header).await?;
    let Some(admin_id) = session.impersonated_by.clone() else {
        return Err(AuthError::bad_request(
            "BAD_REQUEST",
            "You are not impersonating anyone",
        ));
    };
    let admin = repo::user_by_id(&state.pool, &admin_id)
        .await?
        .ok_or_else(|| AuthError {
            status: StatusCode::INTERNAL_SERVER_ERROR,
            code: "INTERNAL_SERVER_ERROR",
            message: "Failed to find user".into(),
            retry_after: None,
        })?;
    let failed_admin_session = || AuthError {
        status: StatusCode::INTERNAL_SERVER_ERROR,
        code: "INTERNAL_SERVER_ERROR",
        message: "Failed to find admin session".into(),
        retry_after: None,
    };
    let admin_cookie = cookies::signed_cookie_value(
        cookie_header,
        "better-auth.admin_session",
        &state.config.secret,
    )
    .ok_or_else(failed_admin_session)?;
    let (admin_token, dont_remember) = match admin_cookie.split_once(':') {
        Some((token, rest)) => (token.to_string(), rest.to_string()),
        None => (admin_cookie, String::new()),
    };
    let admin_session = repo::session_by_token(&state.pool, &admin_token)
        .await?
        .filter(|s| s.user_id == admin.id && s.expires_at > OffsetDateTime::now_utc())
        .ok_or_else(failed_admin_session)?;
    repo::delete_session_by_token(&state.pool, &session.token).await?;
    let now_ms = OffsetDateTime::now_utc().unix_timestamp() * 1000;
    let mut out_cookies = Vec::new();
    if dont_remember.is_empty() {
        out_cookies.push(cookies::session_cookie(
            &admin_session.token,
            &state.config.secret,
            crate::config::SESSION_EXPIRES_SECS,
        )?);
        out_cookies.push(cookies::session_data_cookie(
            &admin_session,
            &admin,
            &state.config.secret,
            now_ms,
        )?);
    } else {
        out_cookies.push(cookies::session_cookie_no_max_age(
            &admin_session.token,
            &state.config.secret,
        )?);
        out_cookies.push(cookies::session_data_cookie_no_max_age(
            &admin_session,
            &admin,
            &state.config.secret,
            now_ms,
        )?);
    }
    out_cookies.push(cookies::clear_cookie(cookies::ADMIN_SESSION_COOKIE));
    Ok(SignInOutcome {
        body: json!({ "session": admin_session.to_json(), "user": admin.to_json() }),
        cookies: out_cookies,
    })
}

/// POST /admin/remove-user → `{success:true}`.
pub async fn remove_user(state: &AuthState, actor: &UserRow, user_id: &str) -> AuthResult<Value> {
    require(
        actor,
        "user",
        "delete",
        "YOU_ARE_NOT_ALLOWED_TO_DELETE_USERS",
        "You are not allowed to delete users",
    )?;
    if user_id == actor.id {
        return Err(AuthError::bad_request(
            "YOU_CANNOT_REMOVE_YOURSELF",
            "You cannot remove yourself",
        ));
    }
    target_user(state, user_id).await?;
    let removed = repo::delete_user_cascade(&state.pool, user_id)
        .await
        .unwrap_or(false);
    if !removed || repo::user_by_id(&state.pool, user_id).await?.is_some() {
        return Err(AuthError::bad_request(
            "FAILED_TO_DELETE_USER",
            "Failed to delete user",
        ));
    }
    Ok(json!({ "success": true }))
}

/// POST /admin/list-user-sessions → `{sessions}` (tokens included,
/// BA parseSessionOutput shape).
pub async fn list_user_sessions(
    state: &AuthState,
    actor: &UserRow,
    user_id: &str,
) -> AuthResult<Value> {
    require(
        actor,
        "session",
        "list",
        "YOU_ARE_NOT_ALLOWED_TO_LIST_USERS_SESSIONS",
        "You are not allowed to list users sessions",
    )?;
    let sessions = repo::list_sessions(&state.pool, user_id).await?;
    Ok(json!({
        "sessions": sessions.iter().map(SessionRow::to_json).collect::<Vec<_>>()
    }))
}

/// POST /admin/revoke-user-session → `{success}` (false when the
/// session row survives, BA re-read check).
pub async fn revoke_user_session(
    state: &AuthState,
    actor: &UserRow,
    session_token: &str,
) -> AuthResult<Value> {
    require(
        actor,
        "session",
        "revoke",
        "YOU_ARE_NOT_ALLOWED_TO_REVOKE_USERS_SESSIONS",
        "You are not allowed to revoke users sessions",
    )?;
    repo::delete_session_by_token(&state.pool, session_token).await?;
    let remaining = repo::session_by_token(&state.pool, session_token).await?;
    Ok(json!({ "success": remaining.is_none() }))
}

/// POST /admin/revoke-user-sessions → `{success:true}`.
pub async fn revoke_user_sessions(
    state: &AuthState,
    actor: &UserRow,
    user_id: &str,
) -> AuthResult<Value> {
    require(
        actor,
        "session",
        "revoke",
        "YOU_ARE_NOT_ALLOWED_TO_REVOKE_USERS_SESSIONS",
        "You are not allowed to revoke users sessions",
    )?;
    repo::delete_user_sessions(&state.pool, user_id).await?;
    Ok(json!({ "success": true }))
}

fn password_bounds(password: &str) -> AuthResult<()> {
    let units = password.encode_utf16().count();
    if units < 8 {
        return Err(AuthError::bad_request(
            "PASSWORD_TOO_SHORT",
            "Password too short",
        ));
    }
    if units > 128 {
        return Err(AuthError::bad_request(
            "PASSWORD_TOO_LONG",
            "Password too long",
        ));
    }
    Ok(())
}

/// POST /admin/set-user-password → `{status:true}`. Creates the
/// credential account when missing (BA createAccount leg).
pub async fn set_user_password(
    state: &AuthState,
    actor: &UserRow,
    user_id: &str,
    new_password: &str,
) -> AuthResult<Value> {
    require(
        actor,
        "user",
        "set-password",
        "YOU_ARE_NOT_ALLOWED_TO_SET_USERS_PASSWORD",
        "You are not allowed to set users password",
    )?;
    password_bounds(new_password)?;
    target_user(state, user_id).await?;
    let hash = hash_password_bounded(state, new_password.to_string()).await?;
    repo::set_credential_password(&state.pool, user_id, &hash, OffsetDateTime::now_utc()).await?;
    Ok(json!({ "status": true }))
}
