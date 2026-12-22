//! Sign-up/email + email verification (send + verify link).
//!
//! Evidence: BA 1.7.30 dist `api/routes/sign-up`,
//! `api/routes/email-verification`, `crypto/jwt`; EcoMate
//! auth-options: requireEmailVerification false, autoSignIn unset
//! (→ auto sign-in, duplicate = 422), sendOnSignUp unset (→ no
//! verification mail on sign-up), verification expiresIn 24 h,
//! platformRole input:false (stripped, never client-settable).

use serde_json::{Value, json};
use time::{Duration, OffsetDateTime};

use crate::config::EMAIL_VERIFICATION_TTL_SECS;
use crate::cookies;
use crate::errors::{AuthError, AuthResult};
use crate::formats::{
    JwtError, create_email_verification_token, generate_id, password_length_ok,
    verify_email_verification_token,
};
use crate::model::UserRow;
use crate::repo;
use crate::service::{AuthState, SignInOutcome, create_session, hash_password_bounded};

/// Minimal email shape gate (BA zod `z.email()`): one `@`, non-empty
/// local/domain, dot in domain, no spaces/control.
pub fn valid_email(email: &str) -> bool {
    let email = email.trim();
    if email.is_empty() || email.len() > 254 || email.bytes().any(|b| b <= b' ' || b == 0x7f) {
        return false;
    }
    let Some((local, domain)) = email.split_once('@') else {
        return false;
    };
    !local.is_empty()
        && !domain.is_empty()
        && !domain.contains('@')
        && domain.contains('.')
        && !domain.starts_with('.')
        && !domain.ends_with('.')
        && !domain.contains("..")
}

fn password_bounds_error(password: &str) -> Option<AuthError> {
    let units = password.encode_utf16().count();
    if units < 8 {
        Some(AuthError::bad_request(
            "PASSWORD_TOO_SHORT",
            "Password too short",
        ))
    } else if units > 128 {
        Some(AuthError::bad_request(
            "PASSWORD_TOO_LONG",
            "Password too long",
        ))
    } else {
        None
    }
}

/// POST /sign-up/email. Extra body fields are ignored except that
/// platformRole/role/twoFactorEnabled can never be set (input:false).
#[allow(clippy::too_many_arguments)]
pub async fn sign_up_email(
    state: &AuthState,
    name: &str,
    email: &str,
    password: &str,
    image: Option<&str>,
    remember: bool,
    ip: &str,
    user_agent: Option<&str>,
) -> AuthResult<SignInOutcome> {
    if !valid_email(email) {
        return Err(AuthError::bad_request("INVALID_EMAIL", "Invalid email"));
    }
    if password.is_empty() {
        return Err(AuthError::bad_request(
            "INVALID_PASSWORD",
            "Invalid password",
        ));
    }
    if let Some(err) = password_bounds_error(password) {
        return Err(err);
    }
    let normalized = email.trim().to_lowercase();
    if repo::user_by_email(&state.pool, &normalized)
        .await?
        .is_some()
    {
        return Err(AuthError {
            status: axum::http::StatusCode::UNPROCESSABLE_ENTITY,
            code: "USER_ALREADY_EXISTS_USE_ANOTHER_EMAIL",
            message: "User already exists. Use another email.".into(),
            retry_after: None,
        });
    }
    // Hash before creating the user (BA order).
    let hash = hash_password_bounded(state, password.to_string()).await?;
    let now = OffsetDateTime::now_utc();
    let user = UserRow {
        id: generate_id(32),
        name: name.to_string(),
        email: normalized.clone(),
        email_verified: false,
        image: image.map(str::to_string),
        created_at: now,
        updated_at: now,
        two_factor_enabled: Some(false),
        phone_number: None,
        phone_number_verified: None,
        platform_role: None,
        role: None,
        banned: None,
        ban_reason: None,
        ban_expires: None,
    };
    repo::insert_user_with_credential(
        &state.pool,
        &user.id,
        &user.name,
        &user.email,
        user.image.as_deref(),
        &hash,
        now,
    )
    .await
    .map_err(|_| AuthError {
        status: axum::http::StatusCode::UNPROCESSABLE_ENTITY,
        code: "FAILED_TO_CREATE_USER",
        message: "Failed to create user".into(),
        retry_after: None,
    })?;
    // No verification mail on sign-up (sendOnSignUp unset +
    // requireEmailVerification false); auto sign-in.
    create_session(state, &user, Some(ip), user_agent, remember).await
}

fn verification_url(
    state: &AuthState,
    user: &UserRow,
    callback_url: Option<&str>,
) -> AuthResult<String> {
    let now = OffsetDateTime::now_utc().unix_timestamp();
    let token = create_email_verification_token(
        &state.config.secret,
        &user.email,
        None,
        Some(&user.id),
        None,
        now,
        EMAIL_VERIFICATION_TTL_SECS,
    )?;
    let callback = percent_encode(callback_url.unwrap_or("/"));
    Ok(format!(
        "{}/api/better-auth/verify-email?token={token}&callbackURL={callback}",
        state.config.public_url
    ))
}

fn percent_encode(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    for b in s.bytes() {
        match b {
            b'A'..=b'Z'
            | b'a'..=b'z'
            | b'0'..=b'9'
            | b'-'
            | b'_'
            | b'.'
            | b'!'
            | b'~'
            | b'*'
            | b'\''
            | b'('
            | b')' => out.push(b as char),
            _ => out.push_str(&format!("%{b:02X}")),
        }
    }
    out
}

async fn send_verification_mail(
    state: &AuthState,
    user: &UserRow,
    callback_url: Option<&str>,
) -> AuthResult<()> {
    let url = verification_url(state, user, callback_url)?;
    state
        .mailer
        .send_auth_mail(&user.email, "verification", None, Some(&url))
        .await
        .map_err(|_| AuthError::internal())
}

/// POST /send-verification-email. With a session: email must match
/// (EMAIL_MISMATCH) and be unverified (EMAIL_ALREADY_VERIFIED).
/// Without: always `{status:true}` with a 500 ms floor; mail only
/// when the user exists and is unverified (anti-enumeration).
pub async fn send_verification_email(
    state: &AuthState,
    email: &str,
    callback_url: Option<&str>,
    session_user: Option<&UserRow>,
) -> AuthResult<()> {
    if let Some(user) = session_user {
        if user.email.to_lowercase() != email.trim().to_lowercase() {
            return Err(AuthError::bad_request("EMAIL_MISMATCH", "Email mismatch"));
        }
        if user.email_verified {
            return Err(AuthError::bad_request(
                "EMAIL_ALREADY_VERIFIED",
                "Email is already verified",
            ));
        }
        return send_verification_mail(state, user, callback_url).await;
    }
    let start = std::time::Instant::now();
    let mut outcome = Ok(());
    if let Some(user) = repo::user_by_email(&state.pool, email.trim()).await?
        && !user.email_verified
    {
        outcome = send_verification_mail(state, &user, callback_url).await;
    }
    let elapsed = start.elapsed();
    if elapsed < Duration::milliseconds(500).unsigned_abs() {
        tokio::time::sleep(Duration::milliseconds(500).unsigned_abs() - elapsed).await;
    }
    outcome
}

/// GET /verify-email outcome: redirect target or JSON body.
pub enum VerifyEmailOutcome {
    /// 302 to callbackURL (success or `?error=<code>`).
    Redirect(String),
    /// JSON body.
    Json(Value),
}

fn error_outcome(
    callback_url: Option<&str>,
    code: &'static str,
    message: &str,
) -> Result<VerifyEmailOutcome, AuthError> {
    match callback_url {
        Some(callback) => {
            let sep = if callback.contains('?') { '&' } else { '?' };
            Ok(VerifyEmailOutcome::Redirect(format!(
                "{callback}{sep}error={code}"
            )))
        }
        None => Err(AuthError::unauthorized(code, message.to_string())),
    }
}

/// GET /verify-email?token&callbackURL. Plain verification plus the
/// change-email two-step legs (confirmation → verification) and the
/// legacy updateTo leg, per dist. autoSignInAfterVerification is
/// unset in EcoMate → no session is minted here.
pub async fn verify_email(
    state: &AuthState,
    token: &str,
    callback_url: Option<&str>,
    session_user: Option<&UserRow>,
) -> AuthResult<VerifyEmailOutcome> {
    let now = OffsetDateTime::now_utc();
    let claims =
        match verify_email_verification_token(&state.config.secret, token, now.unix_timestamp()) {
            Ok(claims) => claims,
            Err(JwtError::Expired) => {
                return error_outcome(callback_url, "TOKEN_EXPIRED", "Token expired");
            }
            Err(JwtError::Invalid) => {
                return error_outcome(callback_url, "INVALID_TOKEN", "Invalid token");
            }
        };
    if let Some(update_to) = &claims.update_to {
        let Some(user_id) = &claims.user_id else {
            return error_outcome(callback_url, "INVALID_TOKEN", "Invalid token");
        };
        let Some(bound) = repo::user_by_id(&state.pool, user_id).await? else {
            return error_outcome(callback_url, "USER_NOT_FOUND", "User not found");
        };
        if bound.email.to_lowercase() != claims.email {
            return error_outcome(callback_url, "INVALID_TOKEN", "Invalid token");
        }
        if let Some(session_user) = session_user
            && session_user.id != bound.id
        {
            return error_outcome(callback_url, "INVALID_USER", "Invalid user");
        }
        return change_email_leg(
            state,
            &bound,
            update_to,
            claims.request_type.as_deref(),
            callback_url,
        )
        .await;
    }
    let Some(user) = repo::user_by_email(&state.pool, &claims.email).await? else {
        return error_outcome(callback_url, "USER_NOT_FOUND", "User not found");
    };
    if let Some(user_id) = &claims.user_id
        && *user_id != user.id
    {
        return error_outcome(callback_url, "INVALID_TOKEN", "Invalid token");
    }
    if !user.email_verified {
        repo::mark_email_verified(&state.pool, &user.id, now).await?;
    }
    Ok(match callback_url {
        Some(callback) => VerifyEmailOutcome::Redirect(callback.to_string()),
        None => VerifyEmailOutcome::Json(json!({ "status": true, "user": null })),
    })
}

async fn change_email_leg(
    state: &AuthState,
    bound: &UserRow,
    update_to: &str,
    request_type: Option<&str>,
    callback_url: Option<&str>,
) -> AuthResult<VerifyEmailOutcome> {
    let now = OffsetDateTime::now_utc();
    match request_type {
        Some("change-email-confirmation") => {
            // Send the verification link to the NEW email.
            let token = create_email_verification_token(
                &state.config.secret,
                &bound.email,
                Some(update_to),
                Some(&bound.id),
                Some("change-email-verification"),
                now.unix_timestamp(),
                EMAIL_VERIFICATION_TTL_SECS,
            )?;
            let callback = percent_encode(callback_url.unwrap_or("/"));
            let url = format!(
                "{}/api/better-auth/verify-email?token={token}&callbackURL={callback}",
                state.config.public_url
            );
            let _ = state
                .mailer
                .send_auth_mail(update_to, "verification", None, Some(&url))
                .await;
            Ok(match callback_url {
                Some(callback) => VerifyEmailOutcome::Redirect(callback.to_string()),
                None => VerifyEmailOutcome::Json(json!({ "status": true })),
            })
        }
        Some("change-email-verification") => {
            repo::update_user_email(&state.pool, &bound.id, update_to, bound.email_verified, now)
                .await?;
            let mut updated = bound.clone();
            updated.email = update_to.to_string();
            Ok(match callback_url {
                Some(callback) => VerifyEmailOutcome::Redirect(callback.to_string()),
                None => {
                    VerifyEmailOutcome::Json(json!({ "status": true, "user": updated.to_json() }))
                }
            })
        }
        _ => {
            // Legacy: update immediately, unverified, mail new link.
            repo::update_user_email(&state.pool, &bound.id, update_to, false, now).await?;
            let mut updated = bound.clone();
            updated.email = update_to.to_string();
            updated.email_verified = false;
            let _ = send_verification_mail(state, &updated, callback_url).await;
            Ok(match callback_url {
                Some(callback) => VerifyEmailOutcome::Redirect(callback.to_string()),
                None => {
                    VerifyEmailOutcome::Json(json!({ "status": true, "user": updated.to_json() }))
                }
            })
        }
    }
}

/// Session user for optional-session endpoints (cookie → DB), or None.
pub async fn optional_session_user(
    state: &AuthState,
    cookie_header: &str,
) -> AuthResult<Option<UserRow>> {
    let Some(token) = cookies::session_token_from_cookies(cookie_header, &state.config.secret)
    else {
        return Ok(None);
    };
    let now = OffsetDateTime::now_utc();
    let Some(session) = repo::session_by_token(&state.pool, &token)
        .await?
        .filter(|s| s.expires_at > now)
    else {
        return Ok(None);
    };
    Ok(repo::user_by_id(&state.pool, &session.user_id).await?)
}

/// Re-export for handlers: password bounds used by sign-up.
pub fn signup_password_ok(password: &str) -> bool {
    password_length_ok(password)
}
