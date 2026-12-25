//! Two-factor plugin endpoints: enable, disable, verify-totp,
//! verify-backup-code, generate-backup-codes, get-totp-uri.
//!
//! Evidence: BA 1.7.30 dist `plugins/two-factor/{index,
//! verify-two-factor,totp,backup-codes}`; EcoMate config: digits 6,
//! period 30, backup 10×10 storeBackupCodes encrypted, accountLockout
//! 10 failed / 900 s, issuer EcoMate, otpOptions unset (OTP method
//! not configured), skipVerificationOnEnable unset.
//!
//! Challenge flow: sign-in mints `2fa-{20}` + `2fa-attempts-{id}`
//! rows (600 s); verify consumes attempts (5 per challenge, atomic
//! consume/rearm) and the challenge itself on success; account
//! lockout counts consecutive failures across challenges.

use serde_json::{Value, json};
use time::{Duration, OffsetDateTime};

use crate::config::{APP_NAME, TRUST_DEVICE_MAX_AGE_SECS};
use crate::cookies;
use crate::errors::{AuthError, AuthResult};
use crate::formats::{
    generate_backup_codes, generate_id, generate_random_string, otpauth_url,
    symmetric_decrypt_versioned, symmetric_encrypt, totp_key_bytes, trust_device_token,
    two_factor_attempts_identifier, verify_totp_bytes,
};
use ecomate_core::mfa_policy::{disable_forbidden, enable_forbidden};

use crate::mfa;
use crate::model::{SessionRow, TwoFactorRow, UserRow};
use crate::repo;
use crate::service::{AuthState, SignInOutcome, create_session, validate_user_password};

/// Account lockout: max consecutive failures (auth-options).
pub const MAX_FAILED_ATTEMPTS: i32 = 10;
/// Account lockout duration seconds.
pub const LOCKOUT_DURATION_SECS: i64 = 900;
/// Attempts allowed per challenge (beginAttempt(5)).
pub const CHALLENGE_ALLOWED_ATTEMPTS: u32 = 5;

fn decrypt(state: &AuthState, stored: &str) -> AuthResult<String> {
    Ok(symmetric_decrypt_versioned(
        &state.config.secret_key_refs(),
        Some(&state.config.secret),
        stored,
    )?)
}

fn encode_backup_codes(state: &AuthState, codes: &[String]) -> AuthResult<String> {
    Ok(symmetric_encrypt(
        &state.config.secret,
        &serde_json::to_string(codes).unwrap_or_else(|_| "[]".to_string()),
    )?)
}

fn decode_backup_codes(state: &AuthState, stored: &str) -> Option<Vec<String>> {
    let plain = decrypt(state, stored).ok()?;
    serde_json::from_str::<Vec<String>>(&plain).ok()
}

/// Impersonated sessions may never enrol/disable/reset MFA.
pub(crate) fn impersonation_forbidden() -> AuthError {
    AuthError::forbidden(
        "IMPERSONATION_MFA_FORBIDDEN",
        "MFA cannot be managed during an impersonated session",
    )
}

/// POST /two-factor/enable (session + password). Creates/replaces an
/// UNVERIFIED row; twoFactorEnabled flips on first verify-totp.
/// Forbidden only when EVERY held context is `disabled`.
#[allow(clippy::too_many_arguments)]
pub async fn enable(
    state: &AuthState,
    user: &UserRow,
    password: Option<&str>,
    method: Option<&str>,
    issuer: Option<&str>,
    impersonated: bool,
    host_org: Option<&str>,
) -> AuthResult<Value> {
    if impersonated {
        return Err(impersonation_forbidden());
    }
    validate_user_password(state, &user.id, password).await?;
    if method == Some("otp") {
        return Err(AuthError::bad_request(
            "OTP_NOT_CONFIGURED",
            "OTP is not available",
        ));
    }
    let contexts = mfa::held_contexts(state, user, host_org).await?;
    if enable_forbidden(&contexts) {
        return Err(AuthError::forbidden(
            "MFA_DISABLED_BY_POLICY",
            "Two-factor authentication is disabled by policy for your role",
        ));
    }
    let existing = repo::two_factor_by_user(&state.pool, &user.id).await?;
    if let Some(row) = &existing
        && row.verified != Some(false)
    {
        return Err(AuthError::bad_request(
            "TOTP_ALREADY_ENABLED",
            "TOTP is already enabled",
        ));
    }
    let backup_codes = generate_backup_codes();
    let secret = generate_random_string(32);
    let secret_enc = symmetric_encrypt(&state.config.secret, &secret)?;
    let backup_enc = encode_backup_codes(state, &backup_codes)?;
    match &existing {
        Some(row) => {
            repo::update_two_factor_secret(&state.pool, &row.id, &secret_enc, &backup_enc).await?;
        }
        None => {
            repo::insert_two_factor(
                &state.pool,
                &generate_id(32),
                &secret_enc,
                &backup_enc,
                &user.id,
            )
            .await?;
        }
    }
    Ok(json!({
        "method": "totp",
        "totpURI": otpauth_url(issuer.unwrap_or(APP_NAME), &user.email, &secret),
        "backupCodes": backup_codes,
    }))
}

/// Verify a TOTP or backup code for a sensitive session action
/// (disable / regenerate backup codes). Lockout applies exactly
/// as on sign-in: failures count toward `failedVerificationCount`
/// and a locked row refuses even a correct code. A backup code
/// is consumed (CAS) so it can never be replayed.
pub(crate) async fn verify_action_code(
    state: &AuthState,
    user: &UserRow,
    code: Option<&str>,
) -> AuthResult<()> {
    let row = repo::two_factor_by_user(&state.pool, &user.id)
        .await?
        .ok_or_else(|| AuthError::bad_request("TOTP_NOT_ENABLED", "TOTP not enabled"))?;
    assert_not_locked(state, &row).await?;
    let code = code
        .map(str::trim)
        .filter(|c| !c.is_empty())
        .ok_or_else(|| {
            AuthError::bad_request(
                "MFA_CODE_REQUIRED",
                "Enter your authenticator code or a backup code to continue",
            )
        })?;
    let secret = decrypt(state, &row.secret)?;
    let now_secs = OffsetDateTime::now_utc().unix_timestamp().max(0) as u64;
    let totp_ok = totp_key_bytes(&secret)
        .map(|key| verify_totp_bytes(&key, code, now_secs))
        .unwrap_or(false);
    if totp_ok {
        repo::reset_two_factor_failures(&state.pool, &row.id).await?;
        return Ok(());
    }
    // Backup-code leg: single-use CAS consume.
    if let Some(codes) = decode_backup_codes(state, &row.backup_codes)
        && codes.iter().any(|c| c == code)
    {
        let remaining: Vec<String> = codes.into_iter().filter(|c| c != code).collect();
        let new_enc = encode_backup_codes(state, &remaining)?;
        if repo::cas_backup_codes(&state.pool, &row.id, &row.backup_codes, &new_enc).await? {
            repo::reset_two_factor_failures(&state.pool, &row.id).await?;
            return Ok(());
        }
    }
    record_failure(state, &row).await?;
    Err(AuthError::unauthorized("INVALID_CODE", "Invalid code"))
}

/// POST /two-factor/disable (sensitive session + password, plus
/// TOTP/backup `code` when enrolled). Forbidden when ANY held
/// context is `required` — platform role or any tenant
/// membership (multi-context strictest). The env kill switch
/// makes SUPERADMIN effective optional, so disable is allowed.
#[allow(clippy::too_many_arguments)]
pub async fn disable(
    state: &AuthState,
    user: &UserRow,
    password: Option<&str>,
    code: Option<&str>,
    cookie_header: &str,
    impersonated: bool,
    host_org: Option<&str>,
) -> AuthResult<SignInOutcome> {
    if impersonated {
        return Err(impersonation_forbidden());
    }
    validate_user_password(state, &user.id, password).await?;
    let contexts = mfa::held_contexts(state, user, host_org).await?;
    if disable_forbidden(&contexts) {
        return Err(if user.platform_role.as_deref() == Some("SUPERADMIN") {
            AuthError::forbidden(
                "SUPERADMIN_MFA_DISABLE_FORBIDDEN",
                "Super admins cannot disable two-factor authentication while policy requires it. Ask another super admin to reset it from the console.",
            )
        } else {
            AuthError::forbidden(
                "MFA_DISABLE_FORBIDDEN",
                "Two-factor authentication is required by policy for your role and cannot be disabled. Ask an administrator to reset it.",
            )
        });
    }
    if user.two_factor_enabled.unwrap_or(false) {
        verify_action_code(state, user, code).await?;
    }
    let now = OffsetDateTime::now_utc();
    repo::set_two_factor_enabled(&state.pool, &user.id, false, now).await?;
    repo::delete_two_factor(&state.pool, &user.id).await?;
    // Trusted-device rows die with the enrolment.
    sqlx::query("DELETE FROM verification WHERE identifier LIKE 'trust-device-%' AND value = $1")
        .bind(&user.id)
        .execute(&state.pool)
        .await
        .map_err(AuthError::from)?;
    let mut out_cookies = Vec::new();
    if let Some(inner) =
        cookies::signed_cookie_value(cookie_header, "trust_device", &state.config.secret)
        && let Some((_, trust_id)) = inner.split_once('!')
    {
        repo::delete_verification_by_identifier(&state.pool, trust_id).await?;
        out_cookies.push(cookies::clear_cookie(cookies::TRUST_DEVICE_COOKIE));
    }
    mfa::notify(state, &user.email, "mfa-disabled").await;
    Ok(SignInOutcome {
        body: json!({ "status": true }),
        cookies: out_cookies,
    })
}

/// POST /two-factor/get-totp-uri (session + password). Reveals
/// the TOTP secret, so impersonated sessions are barred.
pub async fn get_totp_uri(
    state: &AuthState,
    user: &UserRow,
    impersonated: bool,
    password: Option<&str>,
) -> AuthResult<Value> {
    if impersonated {
        return Err(impersonation_forbidden());
    }
    let row = repo::two_factor_by_user(&state.pool, &user.id)
        .await?
        .ok_or_else(|| AuthError::bad_request("TOTP_NOT_ENABLED", "TOTP not enabled"))?;
    let secret = decrypt(state, &row.secret)?;
    validate_user_password(state, &user.id, password).await?;
    // Imported base32: secrets keep their stored form in the URI
    // secret param as BA passes the decrypted string through.
    Ok(json!({ "totpURI": otpauth_url(APP_NAME, &user.email, &secret) }))
}

/// POST /two-factor/generate-backup-codes (session + password +
/// TOTP/backup code). Regeneration replaces the whole set; the
/// old codes die immediately.
pub async fn generate_backup_codes_endpoint(
    state: &AuthState,
    user: &UserRow,
    password: Option<&str>,
    code: Option<&str>,
    impersonated: bool,
) -> AuthResult<Value> {
    if impersonated {
        return Err(impersonation_forbidden());
    }
    if !user.two_factor_enabled.unwrap_or(false) {
        return Err(AuthError::bad_request(
            "TWO_FACTOR_NOT_ENABLED",
            "Two factor isn't enabled",
        ));
    }
    validate_user_password(state, &user.id, password).await?;
    verify_action_code(state, user, code).await?;
    let row = repo::two_factor_by_user(&state.pool, &user.id)
        .await?
        .ok_or_else(|| {
            AuthError::bad_request("TWO_FACTOR_NOT_ENABLED", "Two factor isn't enabled")
        })?;
    let backup_codes = generate_backup_codes();
    let backup_enc = encode_backup_codes(state, &backup_codes)?;
    repo::update_backup_codes(&state.pool, &row.id, &backup_enc).await?;
    Ok(json!({ "status": true, "backupCodes": backup_codes }))
}

/// GET /two-factor/backup-codes — remaining count only. Stored
/// codes are never exposed in plaintext view: anyone holding a
/// session could otherwise harvest the full recovery set; the
/// codes are shown once at enable/regenerate, by design.
pub async fn backup_codes_status(state: &AuthState, user: &UserRow) -> AuthResult<Value> {
    let enabled = user.two_factor_enabled.unwrap_or(false);
    let remaining = if enabled {
        match repo::two_factor_by_user(&state.pool, &user.id).await? {
            Some(row) => decode_backup_codes(state, &row.backup_codes)
                .map(|codes| codes.len())
                .unwrap_or(0),
            None => 0,
        }
    } else {
        0
    };
    Ok(json!({
        "enabled": enabled,
        "remaining": remaining,
        "backupCodesRemaining": remaining,
    }))
}

/// Resolved verify context: either an existing session (enrolment
/// verify) or a sign-in challenge.
pub enum VerifyContext {
    /// Existing session user verifying (e.g. enrolment).
    Session {
        /// Session row.
        session: SessionRow,
        /// Session user.
        user: UserRow,
    },
    /// Sign-in challenge from the two_factor cookie.
    Challenge {
        /// Challenge identifier (`2fa-…`).
        identifier: String,
        /// Challenge user.
        user: UserRow,
        /// Challenge expiry (attempts rearm keeps it).
        expires_at: OffsetDateTime,
        /// dont_remember cookie present.
        dont_remember: bool,
    },
}

impl VerifyContext {
    /// The user being verified.
    pub fn user(&self) -> &UserRow {
        match self {
            Self::Session { user, .. } | Self::Challenge { user, .. } => user,
        }
    }

    /// True when this verify completes a sign-in.
    pub fn is_sign_in(&self) -> bool {
        matches!(self, Self::Challenge { .. })
    }
}

/// BA verifyTwoFactor resolution: session wins; else two_factor
/// cookie → verification row → user. Any failure = 401
/// INVALID_TWO_FACTOR_COOKIE.
pub async fn resolve_verify_context(
    state: &AuthState,
    cookie_header: &str,
) -> AuthResult<VerifyContext> {
    if let Ok((session, user)) = crate::service::require_session(state, cookie_header).await {
        return Ok(VerifyContext::Session { session, user });
    }
    let invalid =
        || AuthError::unauthorized("INVALID_TWO_FACTOR_COOKIE", "Invalid two factor cookie");
    let identifier = cookies::signed_cookie_value(
        cookie_header,
        "better-auth.two_factor",
        &state.config.secret,
    )
    .ok_or_else(invalid)?;
    let row = repo::verification_by_identifier(&state.pool, &identifier)
        .await?
        .filter(|r| r.expires_at > OffsetDateTime::now_utc())
        .ok_or_else(invalid)?;
    let user = repo::user_by_id(&state.pool, &row.value)
        .await?
        .ok_or_else(invalid)?;
    let dont_remember = cookies::signed_cookie_value(
        cookie_header,
        "better-auth.dont_remember",
        &state.config.secret,
    )
    .is_some();
    Ok(VerifyContext::Challenge {
        identifier,
        user,
        expires_at: row.expires_at,
        dont_remember,
    })
}

/// beginAttempt: atomically consume the attempts row; exhausted
/// budget kills the challenge (400 TOO_MANY_ATTEMPTS…).
async fn begin_attempt(
    state: &AuthState,
    identifier: &str,
    expires_at: OffsetDateTime,
) -> AuthResult<u32> {
    let attempts_id = two_factor_attempts_identifier(identifier);
    // DB/decode errors must surface as 500, never masquerade as an
    // expired challenge (2026-12-25: missing RETURNING column was
    // swallowed here -> instant "session expired" on correct code).
    let consumed = repo::consume_verification(&state.pool, &attempts_id).await?;
    let Some(consumed) = consumed else {
        return Err(AuthError::unauthorized(
            "INVALID_TWO_FACTOR_COOKIE",
            "Invalid two factor cookie",
        ));
    };
    let attempts = consumed
        .value
        .parse::<u32>()
        .unwrap_or(CHALLENGE_ALLOWED_ATTEMPTS);
    if attempts >= CHALLENGE_ALLOWED_ATTEMPTS {
        let _ = repo::consume_verification(&state.pool, identifier).await;
        return Err(AuthError::bad_request(
            "TOO_MANY_ATTEMPTS_REQUEST_NEW_CODE",
            "Too many attempts. Please request a new code.",
        ));
    }
    let _ = expires_at;
    Ok(attempts)
}

async fn rearm_attempt(
    state: &AuthState,
    identifier: &str,
    count: u32,
    expires_at: OffsetDateTime,
) {
    let now = OffsetDateTime::now_utc();
    let _ = repo::replace_verification(
        &state.pool,
        &two_factor_attempts_identifier(identifier),
        &count.to_string(),
        expires_at,
        now,
    )
    .await;
}

pub(crate) async fn assert_not_locked(state: &AuthState, row: &TwoFactorRow) -> AuthResult<()> {
    let Some(locked_until) = row.locked_until else {
        return Ok(());
    };
    if locked_until > OffsetDateTime::now_utc() {
        return Err(AuthError {
            status: axum::http::StatusCode::TOO_MANY_REQUESTS,
            code: "ACCOUNT_TEMPORARILY_LOCKED",
            message: "Too many failed verification attempts. Your account is temporarily locked. Please try again later.".into(),
            retry_after: None,
        });
    }
    repo::reset_two_factor_failures(&state.pool, &row.id).await?;
    Ok(())
}

pub(crate) async fn record_failure(state: &AuthState, row: &TwoFactorRow) -> AuthResult<()> {
    let count = repo::increment_two_factor_failures(&state.pool, &row.id).await?;
    if count >= MAX_FAILED_ATTEMPTS {
        let until = OffsetDateTime::now_utc() + Duration::seconds(LOCKOUT_DURATION_SECS);
        repo::lock_two_factor(&state.pool, &row.id, MAX_FAILED_ATTEMPTS, until).await?;
    }
    Ok(())
}

/// valid(): consume challenge, mint session, expire two_factor
/// cookie, optional trust-device issuance. Session context returns
/// the existing session token with no new cookies.
pub(crate) async fn valid(
    state: &AuthState,
    ctx: &VerifyContext,
    trust_device: bool,
    ip: &str,
    user_agent: Option<&str>,
) -> AuthResult<SignInOutcome> {
    match ctx {
        VerifyContext::Session { session, user } => Ok(SignInOutcome {
            body: json!({ "token": session.token, "user": user.to_json() }),
            cookies: vec![],
        }),
        VerifyContext::Challenge {
            identifier,
            user,
            dont_remember,
            ..
        } => {
            let consumed = repo::consume_verification(&state.pool, identifier).await?;
            match consumed {
                Some(row) if row.value == user.id => {}
                _ => {
                    return Err(AuthError::unauthorized(
                        "INVALID_TWO_FACTOR_COOKIE",
                        "Invalid two factor cookie",
                    ));
                }
            }
            let mut outcome =
                create_session(state, user, Some(ip), user_agent, !dont_remember).await?;
            outcome
                .cookies
                .push(cookies::clear_cookie(cookies::TWO_FACTOR_COOKIE));
            if trust_device {
                let trust_identifier = format!("trust-device-{}", generate_random_string(32));
                let token = trust_device_token(&user.id, &trust_identifier, &state.config.secret)?;
                let now = OffsetDateTime::now_utc();
                repo::replace_verification(
                    &state.pool,
                    &trust_identifier,
                    &user.id,
                    now + Duration::seconds(TRUST_DEVICE_MAX_AGE_SECS),
                    now,
                )
                .await?;
                outcome.cookies.push(cookies::signed_cookie(
                    cookies::TRUST_DEVICE_COOKIE,
                    &format!("{token}!{trust_identifier}"),
                    &state.config.secret,
                    TRUST_DEVICE_MAX_AGE_SECS,
                )?);
                outcome
                    .cookies
                    .push(cookies::clear_cookie(cookies::DONT_REMEMBER_COOKIE));
            }
            Ok(outcome)
        }
    }
}

/// POST /two-factor/verify-totp.
#[allow(clippy::too_many_arguments)]
pub async fn verify_totp(
    state: &AuthState,
    cookie_header: &str,
    code: &str,
    trust_device: bool,
    ip: &str,
    user_agent: Option<&str>,
) -> AuthResult<SignInOutcome> {
    let ctx = resolve_verify_context(state, cookie_header).await?;
    let user = ctx.user().clone();
    let is_sign_in = ctx.is_sign_in();
    let row = repo::two_factor_by_user(&state.pool, &user.id)
        .await?
        .ok_or_else(|| AuthError::bad_request("TOTP_NOT_ENABLED", "TOTP not enabled"))?;
    if is_sign_in && row.verified == Some(false) {
        return Err(AuthError::bad_request(
            "TOTP_NOT_ENABLED",
            "TOTP not enabled",
        ));
    }
    if is_sign_in {
        assert_not_locked(state, &row).await?;
    }
    let attempt = match &ctx {
        VerifyContext::Challenge {
            identifier,
            expires_at,
            ..
        } => Some((
            identifier.clone(),
            *expires_at,
            begin_attempt(state, identifier, *expires_at).await?,
        )),
        VerifyContext::Session { .. } => None,
    };
    let secret = match decrypt(state, &row.secret) {
        Ok(secret) => secret,
        Err(err) => {
            if let Some((identifier, expires_at, attempts)) = &attempt {
                rearm_attempt(state, identifier, *attempts, *expires_at).await;
            }
            return Err(err);
        }
    };
    let now_secs = OffsetDateTime::now_utc().unix_timestamp().max(0) as u64;
    let status = totp_key_bytes(&secret)
        .map(|key| verify_totp_bytes(&key, code, now_secs))
        .unwrap_or(false);
    if !status {
        if let Some((identifier, expires_at, attempts)) = &attempt {
            rearm_attempt(state, identifier, attempts + 1, *expires_at).await;
        }
        if is_sign_in {
            record_failure(state, &row).await?;
        }
        return Err(AuthError::unauthorized("INVALID_CODE", "Invalid code"));
    }
    if is_sign_in {
        repo::reset_two_factor_failures(&state.pool, &row.id).await?;
    }
    if row.verified != Some(true) {
        // Enrolment completion: an impersonated session may
        // never enrol MFA on the impersonated account.
        if let VerifyContext::Session { session, .. } = &ctx
            && session.impersonated_by.is_some()
        {
            return Err(impersonation_forbidden());
        }
        let was_enabled = user.two_factor_enabled.unwrap_or(false);
        if !was_enabled {
            repo::set_two_factor_enabled(&state.pool, &user.id, true, OffsetDateTime::now_utc())
                .await?;
        }
        repo::set_two_factor_verified(&state.pool, &row.id).await?;
        if !was_enabled {
            mfa::notify(state, &user.email, "mfa-enabled").await;
        }
    }
    valid(state, &ctx, trust_device, ip, user_agent).await
}

/// POST /two-factor/verify-backup-code (single-use, CAS consume).
#[allow(clippy::too_many_arguments)]
pub async fn verify_backup_code(
    state: &AuthState,
    cookie_header: &str,
    code: &str,
    trust_device: bool,
    disable_session: bool,
    ip: &str,
    user_agent: Option<&str>,
) -> AuthResult<SignInOutcome> {
    let ctx = resolve_verify_context(state, cookie_header).await?;
    let user = ctx.user().clone();
    let is_sign_in = ctx.is_sign_in();
    let row = repo::two_factor_by_user(&state.pool, &user.id)
        .await?
        .ok_or_else(|| {
            AuthError::bad_request("BACKUP_CODES_NOT_ENABLED", "Backup codes aren't enabled")
        })?;
    if is_sign_in {
        assert_not_locked(state, &row).await?;
    }
    let attempt = match &ctx {
        VerifyContext::Challenge {
            identifier,
            expires_at,
            ..
        } => Some((
            identifier.clone(),
            *expires_at,
            begin_attempt(state, identifier, *expires_at).await?,
        )),
        VerifyContext::Session { .. } => None,
    };
    let codes = decode_backup_codes(state, &row.backup_codes);
    let valid_code = codes
        .as_ref()
        .map(|list| list.iter().any(|c| c == code))
        .unwrap_or(false);
    if !valid_code {
        if let Some((identifier, expires_at, attempts)) = &attempt {
            rearm_attempt(state, identifier, attempts + 1, *expires_at).await;
        }
        if is_sign_in {
            record_failure(state, &row).await?;
        }
        return Err(AuthError::unauthorized(
            "INVALID_BACKUP_CODE",
            "Invalid backup code",
        ));
    }
    let remaining: Vec<String> = codes
        .unwrap_or_default()
        .into_iter()
        .filter(|c| c != code)
        .collect();
    let new_enc = encode_backup_codes(state, &remaining)?;
    if !repo::cas_backup_codes(&state.pool, &row.id, &row.backup_codes, &new_enc).await? {
        return Err(AuthError {
            status: axum::http::StatusCode::CONFLICT,
            code: "CONFLICT",
            message: "Failed to verify backup code. Please try again.".into(),
            retry_after: None,
        });
    }
    if is_sign_in {
        repo::reset_two_factor_failures(&state.pool, &row.id).await?;
    }
    if disable_session {
        return Ok(SignInOutcome {
            body: json!({ "token": null, "user": user.to_json() }),
            cookies: vec![],
        });
    }
    valid(state, &ctx, trust_device, ip, user_agent).await
}

#[cfg(test)]
mod tests {
    use ecomate_core::mfa_policy::{MfaPolicy, disable_forbidden, enable_forbidden};

    #[test]
    fn context_decisions() {
        // SUPERADMIN required (env on) cannot disable; env off
        // resolves to optional upstream, so disable is allowed.
        assert!(disable_forbidden(&[MfaPolicy::Required]));
        assert!(!disable_forbidden(&[MfaPolicy::Optional]));
        // Tenant owner required in one org blocks disable even
        // when the platform context is optional.
        assert!(disable_forbidden(&[
            MfaPolicy::Optional,
            MfaPolicy::Required
        ]));
        // Enable blocked only when every context is disabled.
        assert!(enable_forbidden(&[MfaPolicy::Disabled]));
        assert!(!enable_forbidden(&[
            MfaPolicy::Disabled,
            MfaPolicy::Optional
        ]));
    }
}
