//! Email OTP (storeOTP encrypted), phone OTP (plaintext at rest in
//! 1.7.30), password reset. Attempts: 5, TTL 900s, rotate-on-resend
//! (auth-options evidence). H4 guard + USER_NOT_FOUND enumeration are
//! deliberate Node behaviours — replicated, not silently fixed.

use time::{Duration, OffsetDateTime};

use crate::config::{OTP_ALLOWED_ATTEMPTS, OTP_TTL_SECS, RESET_TOKEN_TTL_SECS};
use crate::errors::{AuthError, AuthResult};
use crate::formats::{
    email_otp_identifier, generate_id, generate_otp, phone_otp_identifier,
    reset_password_identifier, split_otp_value, symmetric_decrypt_versioned, symmetric_encrypt,
};
use crate::model::UserRow;
use crate::repo;
use crate::service::{
    AuthState, SignInOutcome, create_session, hash_password_bounded, mask_phone,
    trust_device_valid, two_factor_challenge,
};

/// Bangladesh mobile validator `^\+8801[3-9]\d{8}$`.
pub fn valid_bd_phone(phone: &str) -> bool {
    // Bangla digits (০১৭…) fold to ASCII before the ASCII-only check.
    let folded = ecomate_core::phone::fold_bangla_digits(phone);
    let Some(rest) = folded.strip_prefix("+8801") else {
        return false;
    };
    rest.len() == 9
        && rest.bytes().all(|b| b.is_ascii_digit())
        && matches!(rest.as_bytes()[0], b'3'..=b'9')
}

/// Resend inside this window re-sends the SAME code: a double
/// click / resend can never invalidate the code already in the
/// user's inbox (the intermittent "code never works" class).
pub const OTP_RESEND_DEDUPE_SECS: i64 = 60;

pub fn otp_reusable(
    created_at: OffsetDateTime,
    expires_at: OffsetDateTime,
    now: OffsetDateTime,
) -> bool {
    expires_at > now && (now - created_at).whole_seconds() < OTP_RESEND_DEDUPE_SECS
}

async fn store_email_otp(state: &AuthState, kind: &str, email: &str) -> AuthResult<String> {
    let now = OffsetDateTime::now_utc();
    if let Some(row) =
        repo::verification_by_identifier(&state.pool, &email_otp_identifier(kind, email)).await?
        && otp_reusable(row.created_at, row.expires_at, now)
    {
        let (stored, _) = split_otp_value(&row.value);
        let plain = symmetric_decrypt_versioned(
            &state.config.secret_key_refs(),
            Some(&state.config.secret),
            stored,
        )
        .unwrap_or_default();
        if !plain.is_empty() {
            tracing::info!(kind, "auth.otp.resend_deduped");
            return Ok(plain);
        }
    }
    let code = generate_otp(6);
    let stored = symmetric_encrypt(&state.config.secret, &code)?;
    repo::replace_verification(
        &state.pool,
        &email_otp_identifier(kind, email),
        &format!("{stored}:0"),
        now + Duration::seconds(OTP_TTL_SECS),
        now,
    )
    .await?;
    Ok(code)
}

/// Consume an email OTP; wrong code writes attempts+1, budget
/// exhausted deletes the row (BA semantics).
async fn consume_email_otp(
    state: &AuthState,
    kind: &str,
    email: &str,
    code: &str,
) -> AuthResult<bool> {
    let identifier = email_otp_identifier(kind, email);
    let Some(row) = repo::verification_by_identifier(&state.pool, &identifier).await? else {
        return Ok(false);
    };
    let now = OffsetDateTime::now_utc();
    if row.expires_at <= now {
        repo::delete_verification(&state.pool, &row.id).await?;
        return Ok(false);
    }
    let (stored, attempts) = split_otp_value(&row.value);
    let plain = symmetric_decrypt_versioned(
        &state.config.secret_key_refs(),
        Some(&state.config.secret),
        stored,
    )
    .unwrap_or_default();
    if plain == code && !plain.is_empty() {
        repo::delete_verification(&state.pool, &row.id).await?;
        return Ok(true);
    }
    let next = attempts + 1;
    if next >= OTP_ALLOWED_ATTEMPTS {
        repo::delete_verification(&state.pool, &row.id).await?;
    } else {
        repo::update_verification_value(&state.pool, &row.id, &format!("{stored}:{next}"), now)
            .await?;
    }
    Ok(false)
}

/// POST /email-otp/send-verification-otp (type sign-in default).
/// Unknown email → USER_NOT_FOUND (enumerable by design today).
pub async fn send_email_otp(state: &AuthState, email: &str, kind: &str) -> AuthResult<()> {
    let key = email.trim().to_lowercase();
    let user = repo::user_by_email(&state.pool, &key).await?;
    if user.is_none() {
        return Err(AuthError::bad_request("USER_NOT_FOUND", "User not found"));
    }
    let code = store_email_otp(state, kind, &key).await?;
    // BA emailOTP type -> platform auth-mail kind contract.
    let mail_kind = match kind {
        "sign-in" => "otp-sign-in",
        "forget-password" => "otp-forget-password",
        _ => "otp-email-verification",
    };
    if let Err(e) = state
        .mailer
        .send_auth_mail(&key, mail_kind, Some(&code), None)
        .await
    {
        // Transparent failure: no live code the user never got.
        let _ =
            repo::delete_verification_by_identifier(&state.pool, &email_otp_identifier(kind, &key))
                .await;
        tracing::warn!(kind, "auth.otp.mail_failed_code_revoked");
        return Err(AuthError::internal_logged("otp.send_mail", e));
    }
    tracing::info!(kind, "auth.otp.mail_accepted");
    Ok(())
}

/// POST /sign-in/email-otp. H4: unverified user with an account row
/// gets 403 instead of BA's account-revoking default. Every
/// enrolled user gets the TOTP challenge gate.
#[allow(clippy::too_many_arguments)]
pub async fn sign_in_email_otp(
    state: &AuthState,
    email: &str,
    code: &str,
    ip: &str,
    user_agent: Option<&str>,
    cookie_header: &str,
) -> AuthResult<SignInOutcome> {
    let key = email.trim().to_lowercase();
    let now_s = OffsetDateTime::now_utc().unix_timestamp();
    if state.ip_signin.blocked_until(ip, now_s).is_some() {
        return Err(AuthError::too_many_requests());
    }
    let Some(user) = repo::user_by_email(&state.pool, &key).await? else {
        return Err(AuthError::bad_request("USER_NOT_FOUND", "User not found"));
    };
    if !consume_email_otp(state, "sign-in", &key, code).await? {
        state.ip_signin.record(
            ip,
            now_s,
            state.config.ip_signin_max,
            state.config.ip_signin_window_secs,
            state.config.ip_signin_block_secs,
        );
        return Err(AuthError::bad_request("INVALID_OTP", "Invalid OTP"));
    }
    if user.is_banned(OffsetDateTime::now_utc()) {
        return Err(AuthError::forbidden(
            "BANNED_USER",
            "You have been banned from this application",
        ));
    }
    if !user.email_verified
        && repo::credential_hash(&state.pool, &user.id)
            .await?
            .is_some()
    {
        // H4 hook message class; exact string corpus-owed (coverage doc).
        return Err(AuthError::forbidden(
            "EMAIL_NOT_VERIFIED",
            "Email not verified. Please verify your email before signing in with a code.",
        ));
    }
    repo::mark_email_verified(&state.pool, &user.id, OffsetDateTime::now_utc()).await?;
    state.ip_signin.clear(ip);
    // TOTP challenge for EVERY enrolled user (tenant staff and
    // customers included) — email-OTP must never bypass MFA.
    if user.two_factor_enabled.unwrap_or(false)
        && !trust_device_valid(state, cookie_header, &user.id).await
    {
        return two_factor_challenge(state, &user).await;
    }
    create_session(state, &user, Some(ip), user_agent, true).await
}

/// POST /phone-number/send-otp. Silent not-sent on any gate failure
/// (anti-enumeration / SMS-burn); always success shape. Gates in
/// Node sms-sender order: tenant resolve (request host via the
/// tenant registry) -> user exists by exact +880 number -> member
/// of that tenant org; only then is the tenant's SaaS SMS balance
/// spent via the platform relay.
pub async fn send_phone_otp(state: &AuthState, phone: &str, host: Option<&str>) -> AuthResult<()> {
    // Lookup/storage/SMS all use the folded ASCII form.
    let folded = ecomate_core::phone::fold_bangla_digits(phone);
    let phone = folded.as_str();
    if !valid_bd_phone(phone) {
        return Err(AuthError::bad_request(
            "INVALID_PHONE_NUMBER",
            "Invalid phone number",
        ));
    }
    let tenant_id = match host {
        Some(host) => state.registry.tenant_id_for_host(host).await,
        None => None,
    };
    let Some(tenant_id) = tenant_id else {
        tracing::info!(
            phone = %mask_phone(phone),
            reason = "tenant_unresolved",
            "auth.sms.not_sent"
        );
        return Ok(());
    };
    let user = repo::user_by_phone(&state.pool, phone).await?;
    let Some(user) = user else {
        tracing::info!(phone = %mask_phone(phone), "auth.sms.not_sent");
        return Ok(());
    };
    let member = repo::membership_role(&state.pool, &tenant_id, &user.id)
        .await
        .ok()
        .flatten();
    if member.is_none() {
        tracing::info!(
            phone = %mask_phone(phone),
            reason = "not_tenant_member",
            "auth.sms.not_sent"
        );
        return Ok(());
    }
    let code = generate_otp(6);
    let now = OffsetDateTime::now_utc();
    repo::replace_verification(
        &state.pool,
        &phone_otp_identifier(phone),
        &format!("{code}:0"),
        now + Duration::seconds(OTP_TTL_SECS),
        now,
    )
    .await?;
    let _ = state.sms.send_otp(&tenant_id, phone, &code).await;
    Ok(())
}

/// POST /phone-number/verify.
pub async fn verify_phone_otp(
    state: &AuthState,
    phone: &str,
    code: &str,
    ip: &str,
    user_agent: Option<&str>,
    cookie_header: &str,
) -> AuthResult<SignInOutcome> {
    let folded_phone = ecomate_core::phone::fold_bangla_digits(phone);
    let phone = folded_phone.as_str();
    // The code itself may also be typed in Bangla digits.
    let folded_code = ecomate_core::phone::fold_bangla_digits(code);
    let code = folded_code.as_str();
    if !valid_bd_phone(phone) {
        return Err(AuthError::bad_request(
            "INVALID_PHONE_NUMBER",
            "Invalid phone number",
        ));
    }
    let now_s = OffsetDateTime::now_utc().unix_timestamp();
    if state.ip_signin.blocked_until(ip, now_s).is_some() {
        return Err(AuthError::too_many_requests());
    }
    let identifier = phone_otp_identifier(phone);
    let row = repo::verification_by_identifier(&state.pool, &identifier).await?;
    let now = OffsetDateTime::now_utc();
    let ok = match row {
        Some(row) if row.expires_at > now => {
            let (stored, attempts) = split_otp_value(&row.value);
            if stored == code {
                repo::delete_verification(&state.pool, &row.id).await?;
                true
            } else {
                let next = attempts + 1;
                if next >= OTP_ALLOWED_ATTEMPTS {
                    repo::delete_verification(&state.pool, &row.id).await?;
                } else {
                    repo::update_verification_value(
                        &state.pool,
                        &row.id,
                        &format!("{stored}:{next}"),
                        now,
                    )
                    .await?;
                }
                false
            }
        }
        _ => false,
    };
    if !ok {
        state.ip_signin.record(
            ip,
            now_s,
            state.config.ip_signin_max,
            state.config.ip_signin_window_secs,
            state.config.ip_signin_block_secs,
        );
        return Err(AuthError::bad_request("INVALID_OTP", "Invalid OTP"));
    }
    let user: UserRow = repo::user_by_phone(&state.pool, phone)
        .await?
        .ok_or_else(|| AuthError::bad_request("USER_NOT_FOUND", "User not found"))?;
    repo::mark_phone_verified(&state.pool, &user.id, now).await?;
    state.ip_signin.clear(ip);
    // Phone-OTP must never bypass an enrolled TOTP either.
    if user.two_factor_enabled.unwrap_or(false)
        && !trust_device_valid(state, cookie_header, &user.id).await
    {
        return two_factor_challenge(state, &user).await;
    }
    create_session(state, &user, Some(ip), user_agent, true).await
}

/// Mailed reset-link URL: BA shape, callbackURL = the central
/// reset page unless the caller gave a validated redirectTo.
pub(crate) fn reset_password_mail_url(
    public_url: &str,
    token: &str,
    redirect_to: Option<&str>,
) -> String {
    let callback = redirect_to
        .filter(|v| !v.trim().is_empty())
        .unwrap_or("/auth/reset-password");
    // Simple paths stay literal (callbackURL=/auth/reset-password,
    // previous mail shape); anything with query/fragment chars is
    // percent-encoded so it survives as one query value.
    let encoded;
    let callback = if callback
        .chars()
        .all(|c| c.is_ascii_alphanumeric() || "/-._~".contains(c))
    {
        callback
    } else {
        encoded = crate::oauth_provider::form_encode(callback);
        &encoded
    };
    format!("{public_url}/api/better-auth/reset-password/{token}?callbackURL={callback}")
}

/// POST /request-password-reset — always success shape (no enumeration
/// on this path); token row + mail only when user exists.
pub async fn request_password_reset(
    state: &AuthState,
    email: &str,
    redirect_to: Option<&str>,
) -> AuthResult<()> {
    let key = email.trim().to_lowercase();
    if let Some(user) = repo::user_by_email(&state.pool, &key).await? {
        let token = generate_id(24);
        let now = OffsetDateTime::now_utc();
        repo::replace_verification(
            &state.pool,
            &reset_password_identifier(&token),
            &user.id,
            now + Duration::seconds(RESET_TOKEN_TTL_SECS),
            now,
        )
        .await?;
        let url = reset_password_mail_url(&state.config.public_url, &token, redirect_to);
        let _ = state
            .mailer
            .send_auth_mail(&key, "reset", None, Some(&url))
            .await;
    }
    Ok(())
}

/// POST /reset-password — consume token, set scrypt hash, revoke all
/// sessions (revokeSessionsOnPasswordReset).
pub async fn reset_password(state: &AuthState, token: &str, new_password: &str) -> AuthResult<()> {
    if !crate::formats::password_length_ok(new_password) {
        return Err(AuthError::bad_request(
            "PASSWORD_TOO_SHORT",
            "Password is too short",
        ));
    }
    let identifier = reset_password_identifier(token);
    let row = repo::verification_by_identifier(&state.pool, &identifier).await?;
    let now = OffsetDateTime::now_utc();
    let Some(row) = row.filter(|r| r.expires_at > now) else {
        return Err(AuthError::bad_request(
            "INVALID_TOKEN",
            "Invalid or expired reset token",
        ));
    };
    repo::delete_verification(&state.pool, &row.id).await?;
    let hash = hash_password_bounded(state, new_password.to_string()).await?;
    repo::set_credential_password(&state.pool, &row.value, &hash, now).await?;
    repo::delete_user_sessions(&state.pool, &row.value).await?;
    Ok(())
}

/// POST /email-otp/request-password-reset + /email-otp/reset-password.
pub async fn email_otp_reset_password(
    state: &AuthState,
    email: &str,
    code: &str,
    new_password: &str,
) -> AuthResult<()> {
    if !crate::formats::password_length_ok(new_password) {
        return Err(AuthError::bad_request(
            "PASSWORD_TOO_SHORT",
            "Password is too short",
        ));
    }
    let key = email.trim().to_lowercase();
    let user = repo::user_by_email(&state.pool, &key)
        .await?
        .ok_or_else(|| AuthError::bad_request("USER_NOT_FOUND", "User not found"))?;
    if !consume_email_otp(state, "forget-password", &key, code).await? {
        return Err(AuthError::bad_request("INVALID_OTP", "Invalid OTP"));
    }
    let now = OffsetDateTime::now_utc();
    let hash = hash_password_bounded(state, new_password.to_string()).await?;
    repo::set_credential_password(&state.pool, &user.id, &hash, now).await?;
    repo::delete_user_sessions(&state.pool, &user.id).await?;
    // Node: OTP reset clears lockout + marks email verified.
    let _ = repo::delete_lockout(&state.pool, &key).await;
    let _ = repo::mark_email_verified(&state.pool, &user.id, now).await;
    Ok(())
}

#[cfg(test)]
mod dedupe_tests {
    use super::*;
    #[test]
    fn reset_mail_url_defaults_to_central_reset_page() {
        assert_eq!(
            reset_password_mail_url("https://auth.example", "tok", None),
            "https://auth.example/api/better-auth/reset-password/tok?callbackURL=/auth/reset-password"
        );
        assert_eq!(
            reset_password_mail_url("https://auth.example", "tok", Some("/auth/reset-password")),
            "https://auth.example/api/better-auth/reset-password/tok?callbackURL=/auth/reset-password"
        );
        assert_eq!(
            reset_password_mail_url(
                "https://auth.example",
                "tok",
                Some("https://saas.example/reset?x=1")
            ),
            "https://auth.example/api/better-auth/reset-password/tok?callbackURL=https%3A%2F%2Fsaas.example%2Freset%3Fx%3D1"
        );
    }

    #[test]
    fn resend_window_reuses_code() {
        let t0 = OffsetDateTime::UNIX_EPOCH + Duration::seconds(1_700_000_000);
        assert!(otp_reusable(
            t0,
            t0 + Duration::seconds(900),
            t0 + Duration::seconds(59)
        ));
        assert!(!otp_reusable(
            t0,
            t0 + Duration::seconds(900),
            t0 + Duration::seconds(60)
        ));
        assert!(!otp_reusable(
            t0,
            t0 + Duration::seconds(10),
            t0 + Duration::seconds(20)
        ));
    }
}
