//! Admin plugin user-write legs (wave 27 lane B): create-user,
//! update-user, has-permission. Permission matrix + read/ban legs
//! live in `admin.rs`; evidence there.

use std::collections::BTreeMap;

use axum::http::StatusCode;
use serde_json::{Map, Value, json};
use time::OffsetDateTime;

use crate::admin::{
    DEFAULT_ROLE, has_permission, parse_roles_value, require, target_user, user_not_found,
};
use crate::errors::{AuthError, AuthResult};
use crate::formats::generate_id;
use crate::model::UserRow;
use crate::repo::{self, UserPatch};
use crate::service::{AuthState, hash_password_bounded};
use crate::signup::valid_email;

/// POST /admin/create-user → `{user}`. `actor: None` is the
/// in-process `auth.api.createUser` call (no permission checks);
/// over HTTP (`http=true`) a missing session is 401 before any
/// of this (BA `ctx.request || ctx.headers` rule). Extra `data`
/// fields: role/ban legs are permission-checked like BA;
/// platformRole is stripped (databaseHooks), unknown keys ignored.
#[allow(clippy::too_many_arguments)]
pub async fn create_user(
    state: &AuthState,
    actor: Option<&UserRow>,
    http: bool,
    email: &str,
    password: Option<&str>,
    name: &str,
    role: Option<&Value>,
    data: Option<&Map<String, Value>>,
) -> AuthResult<Value> {
    if actor.is_none() && http {
        return Err(AuthError::unauthorized("UNAUTHORIZED", "Unauthorized"));
    }
    if let Some(actor) = actor {
        require(
            actor,
            "user",
            "create",
            "YOU_ARE_NOT_ALLOWED_TO_CREATE_USERS",
            "You are not allowed to create users",
        )?;
    }
    let empty = Map::new();
    let data = data.unwrap_or(&empty);
    let requested_role = role.or_else(|| data.get("role"));
    let role_joined = match requested_role {
        Some(value) => {
            if let Some(actor) = actor {
                require(
                    actor,
                    "user",
                    "set-role",
                    "YOU_ARE_NOT_ALLOWED_TO_CHANGE_USERS_ROLE",
                    "You are not allowed to change users role",
                )?;
            }
            Some(parse_roles_value(value)?)
        }
        None => None,
    };
    let has_ban_keys = ["banned", "banReason", "banExpires"]
        .iter()
        .any(|key| data.contains_key(*key));
    if has_ban_keys && let Some(actor) = actor {
        require(
            actor,
            "user",
            "ban",
            "YOU_ARE_NOT_ALLOWED_TO_BAN_USERS",
            "You are not allowed to ban users",
        )?;
    }
    let email = email.to_lowercase();
    if !valid_email(&email) {
        return Err(AuthError::bad_request("INVALID_EMAIL", "Invalid email"));
    }
    if let Some(password) = password
        && password.encode_utf16().count() > 128
    {
        return Err(AuthError::bad_request(
            "PASSWORD_TOO_LONG",
            "Password too long",
        ));
    }
    if repo::user_by_email(&state.pool, &email).await?.is_some() {
        return Err(AuthError::bad_request(
            "USER_ALREADY_EXISTS_USE_ANOTHER_EMAIL",
            "User already exists. Use another email.",
        ));
    }
    let hash = match password {
        Some(password) => Some(hash_password_bounded(state, password.to_string()).await?),
        None => None,
    };
    let now = OffsetDateTime::now_utc();
    let user = UserRow {
        id: generate_id(32),
        name: name.to_string(),
        email: email.clone(),
        email_verified: data
            .get("emailVerified")
            .and_then(Value::as_bool)
            .unwrap_or(false),
        image: data
            .get("image")
            .and_then(Value::as_str)
            .map(str::to_string),
        created_at: now,
        updated_at: now,
        two_factor_enabled: Some(false),
        phone_number: data
            .get("phoneNumber")
            .and_then(Value::as_str)
            .map(str::to_string),
        phone_number_verified: data.get("phoneNumberVerified").and_then(Value::as_bool),
        platform_role: None,
        role: Some(
            role_joined
                .clone()
                .unwrap_or_else(|| DEFAULT_ROLE.to_string()),
        ),
        banned: data.get("banned").and_then(Value::as_bool),
        ban_reason: data
            .get("banReason")
            .and_then(Value::as_str)
            .map(str::to_string),
        ban_expires: data.get("banExpires").and_then(parse_date_value),
    };
    repo::insert_admin_user(
        &state.pool,
        &user.id,
        &user.name,
        &user.email,
        user.role.as_deref().unwrap_or(DEFAULT_ROLE),
        user.image.as_deref(),
        user.email_verified,
        user.banned,
        user.ban_reason.as_deref(),
        user.ban_expires,
        hash.as_deref(),
        now,
    )
    .await
    .map_err(|_| AuthError {
        status: StatusCode::INTERNAL_SERVER_ERROR,
        code: "FAILED_TO_CREATE_USER",
        message: "Failed to create user".into(),
        retry_after: None,
    })?;
    Ok(json!({ "user": user.to_json() }))
}

/// ISO-8601 / epoch-ms date value from admin `data` payloads.
fn parse_date_value(value: &Value) -> Option<OffsetDateTime> {
    match value {
        Value::String(s) => {
            OffsetDateTime::parse(s, &time::format_description::well_known::Rfc3339).ok()
        }
        Value::Number(n) => n.as_i64().and_then(|ms| {
            OffsetDateTime::from_unix_timestamp_nanos((ms as i128) * 1_000_000).ok()
        }),
        _ => None,
    }
}

/// POST /admin/update-user → updated user object directly (BA
/// shape). Permission legs in BA order: update → role/set-role →
/// ban → email/set-email → phone/set-phone; then existence.
/// platformRole in `data` is stripped by databaseHooks (never
/// written); unknown keys are ignored.
pub async fn update_user(
    state: &AuthState,
    actor: &UserRow,
    user_id: &str,
    data: &Map<String, Value>,
) -> AuthResult<Value> {
    require(
        actor,
        "user",
        "update",
        "YOU_ARE_NOT_ALLOWED_TO_UPDATE_USERS",
        "You are not allowed to update users",
    )?;
    if data.is_empty() {
        return Err(AuthError::bad_request(
            "NO_DATA_TO_UPDATE",
            "No data to update",
        ));
    }
    if data.contains_key("password") {
        return Err(AuthError::bad_request(
            "PASSWORD_CANNOT_BE_UPDATED_VIA_UPDATE_USER",
            "Password cannot be updated through update-user. Use the set-user-password endpoint instead",
        ));
    }
    if data.contains_key("id") {
        return Err(AuthError::bad_request(
            "USER_ID_CANNOT_BE_UPDATED",
            "User id cannot be updated",
        ));
    }
    let mut patch = UserPatch::default();
    if let Some(role) = data.get("role") {
        require(
            actor,
            "user",
            "set-role",
            "YOU_ARE_NOT_ALLOWED_TO_CHANGE_USERS_ROLE",
            "You are not allowed to change users role",
        )?;
        patch.role = Some(Some(parse_roles_value(role)?));
    }
    if ["banned", "banReason", "banExpires"]
        .iter()
        .any(|key| data.contains_key(*key))
    {
        require(
            actor,
            "user",
            "ban",
            "YOU_ARE_NOT_ALLOWED_TO_BAN_USERS",
            "You are not allowed to ban users",
        )?;
        if data.get("banned").and_then(Value::as_bool) == Some(true) && user_id == actor.id {
            return Err(AuthError::bad_request(
                "YOU_CANNOT_BAN_YOURSELF",
                "You cannot ban yourself",
            ));
        }
    }
    if data.contains_key("email") || data.contains_key("emailVerified") {
        require(
            actor,
            "user",
            "set-email",
            "YOU_ARE_NOT_ALLOWED_TO_SET_USERS_EMAIL",
            "You are not allowed to update users email",
        )?;
        if let Some(email) = data.get("email") {
            let email = email.as_str().unwrap_or_default().to_lowercase();
            if !valid_email(&email) {
                return Err(AuthError::bad_request("INVALID_EMAIL", "Invalid email"));
            }
            if let Some(existing) = repo::user_by_email(&state.pool, &email).await?
                && existing.id != user_id
            {
                return Err(AuthError::bad_request(
                    "USER_ALREADY_EXISTS_USE_ANOTHER_EMAIL",
                    "User already exists. Use another email.",
                ));
            }
            patch.email = Some(email);
        }
        patch.email_verified = data.get("emailVerified").and_then(Value::as_bool);
    }
    if data.contains_key("phoneNumber") || data.contains_key("phoneNumberVerified") {
        require(
            actor,
            "user",
            "set-phone",
            "YOU_ARE_NOT_ALLOWED_TO_SET_USERS_PHONE_NUMBER",
            "You are not allowed to update users phone number",
        )?;
    }
    target_user(state, user_id).await?;
    patch.name = data.get("name").and_then(Value::as_str).map(str::to_string);
    if let Some(image) = data.get("image") {
        patch.image = Some(image.as_str().map(str::to_string));
    }
    if let Some(value) = data.get("twoFactorEnabled") {
        patch.two_factor_enabled = Some(value.as_bool());
    }
    if let Some(value) = data.get("phoneNumber") {
        patch.phone_number = Some(value.as_str().map(str::to_string));
    }
    if let Some(value) = data.get("phoneNumberVerified") {
        patch.phone_number_verified = Some(value.as_bool());
    }
    if let Some(value) = data.get("banned") {
        patch.banned = Some(value.as_bool());
    }
    if let Some(value) = data.get("banReason") {
        patch.ban_reason = Some(value.as_str().map(str::to_string));
    }
    if let Some(value) = data.get("banExpires") {
        patch.ban_expires = Some(parse_date_value(value));
    }
    let updated = repo::patch_user(&state.pool, user_id, &patch, OffsetDateTime::now_utc())
        .await?
        .ok_or_else(user_not_found)?;
    if data.get("banned").and_then(Value::as_bool) == Some(true) {
        repo::delete_user_sessions(&state.pool, user_id).await?;
    }
    Ok(updated.to_json())
}

/// POST /admin/has-permission → `{error:null,success}`.
/// BA order: missing `permissions` (the singular `permission`
/// body passes zod xor then fails here) → 400; HTTP without a
/// session → 401; in-process without userId/role → 400; unknown
/// user → 400. A session, when present, wins over body userId/role.
#[allow(clippy::too_many_arguments)]
pub async fn user_has_permission(
    state: &AuthState,
    actor: Option<&UserRow>,
    http: bool,
    user_id: Option<&str>,
    role: Option<&str>,
    permissions: Option<&BTreeMap<String, Vec<String>>>,
) -> AuthResult<Value> {
    let Some(permissions) = permissions else {
        return Err(AuthError::bad_request(
            "BAD_REQUEST",
            "invalid permission check. no permission(s) were passed.",
        ));
    };
    if actor.is_none() && http {
        return Err(AuthError::unauthorized("UNAUTHORIZED", "Unauthorized"));
    }
    if actor.is_none() && user_id.is_none() && role.is_none() {
        return Err(AuthError::bad_request(
            "BAD_REQUEST",
            "user id or role is required",
        ));
    }
    let effective_role: Option<String> = if let Some(actor) = actor {
        actor.role.clone()
    } else if let Some(role) = role {
        Some(role.to_string())
    } else if let Some(user_id) = user_id {
        match repo::user_by_id(&state.pool, user_id).await? {
            Some(user) => user.role,
            None => {
                return Err(AuthError::bad_request("BAD_REQUEST", "user not found"));
            }
        }
    } else {
        None
    };
    Ok(json!({
        "error": Value::Null,
        "success": has_permission(effective_role.as_deref(), permissions),
    }))
}
