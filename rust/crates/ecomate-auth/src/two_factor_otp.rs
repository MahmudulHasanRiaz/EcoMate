//! Two-factor OTP method endpoints (wave 27 lane B):
//! POST /two-factor/send-otp + POST /two-factor/verify-otp.
//!
//! Evidence: BA 1.7.30 dist `plugins/two-factor/otp/index.mjs` +
//! `verify-two-factor.mjs`; EcoMate auth-options passes NO
//! `otpOptions` to `twoFactor({...})` (totpOptions +
//! backupCodeOptions + accountLockout only), so:
//! - send-otp always fails BEFORE any session/challenge check:
//!   400 `OTP_NOT_CONFIGURED` / "otp isn't configured" (the
//!   endpoint's inline message, not the error-code catalogue's
//!   "OTP is not available" used by enable method=otp).
//! - verify-otp has NO otpOptions gate in BA: it resolves the
//!   session/challenge, applies account lockout on sign-in, then
//!   consumes the `2fa-otp-{key}` verification row. Since send
//!   never issues one in EcoMate, the parity answer is 400
//!   `OTP_HAS_EXPIRED`; the full verify leg below is implemented
//!   anyway (plain storeOTP default, 5 allowed attempts, counter
//!   restore) so a row written by Node — or a future otpOptions
//!   enablement — verifies identically. Enabling send later only
//!   needs a sendOTP seam; no verify change.

use serde_json::json;
use subtle::ConstantTimeEq;
use time::OffsetDateTime;

use crate::errors::{AuthError, AuthResult};
use crate::repo;
use crate::service::{AuthState, SignInOutcome, create_session};
use crate::two_factor::{VerifyContext, assert_not_locked, record_failure, valid};

/// BA otpOptions.allowedAttempts default (otp/index.mjs).
pub const OTP_ALLOWED_ATTEMPTS: u32 = 5;

/// Verification identifier for a verify context key: session
/// contexts key on `{userId}!{sessionId}`, sign-in challenges on
/// the `2fa-…` challenge identifier (verify-two-factor.mjs).
fn otp_identifier(ctx: &VerifyContext) -> String {
    match ctx {
        VerifyContext::Session { session, user } => {
            format!("2fa-otp-{}!{}", user.id, session.id)
        }
        VerifyContext::Challenge { identifier, .. } => format!("2fa-otp-{identifier}"),
    }
}

/// POST /two-factor/send-otp. otpOptions unset in EcoMate →
/// unconditional parity error, no session/challenge resolution,
/// no verification row written, nothing sent.
pub fn send_otp() -> AuthResult<serde_json::Value> {
    Err(AuthError::bad_request(
        "OTP_NOT_CONFIGURED",
        "otp isn't configured",
    ))
}

/// POST /two-factor/verify-otp `{code, trustDevice?}`.
/// Order (otp/index.mjs): resolve session-or-challenge (401
/// INVALID_TWO_FACTOR_COOKIE) → sign-in lockout check → consume
/// `2fa-otp-{key}` (absent/expired-consumed → 400 OTP_HAS_EXPIRED)
/// → attempts budget (≥5 → 400 TOO_MANY_ATTEMPTS_REQUEST_NEW_CODE,
/// row stays consumed) → constant-time compare (plain storage) →
/// success: reset lockout, enrolment leg when twoFactorEnabled is
/// still false (session required, else 400 FAILED_TO_CREATE_
/// SESSION; session replaced), else the shared valid() leg.
/// Failure: row restored with counter+1 at the original expiry,
/// lockout failure recorded on sign-in, 401 INVALID_CODE. The
/// challenge attempts row (`2fa-attempts-…`) is NOT touched by
/// this endpoint in BA (no beginAttempt call) — replicated.
#[allow(clippy::too_many_arguments)]
pub async fn verify_otp(
    state: &AuthState,
    cookie_header: &str,
    code: &str,
    trust_device: bool,
    ip: &str,
    user_agent: Option<&str>,
) -> AuthResult<SignInOutcome> {
    let ctx = crate::two_factor::resolve_verify_context(state, cookie_header).await?;
    let user = ctx.user().clone();
    if let VerifyContext::Session { session, .. } = &ctx
        && session.impersonated_by.is_some()
        && !user.two_factor_enabled.unwrap_or(false)
    {
        return Err(crate::two_factor::impersonation_forbidden());
    }
    let is_sign_in = ctx.is_sign_in();
    // Lockout row only consulted on sign-in (BA: twoFactor stays
    // null for session contexts, so no assert/record/reset there).
    let two_factor_row = if is_sign_in {
        let row = repo::two_factor_by_user(&state.pool, &user.id).await?;
        if let Some(row) = &row {
            assert_not_locked(state, row).await?;
        }
        row
    } else {
        None
    };
    let identifier = otp_identifier(&ctx);
    let consumed = repo::consume_verification(&state.pool, &identifier)
        .await?
        .ok_or_else(|| AuthError::bad_request("OTP_HAS_EXPIRED", "OTP has expired"))?;
    let (stored_otp, attempts) = parse_otp_value(&consumed.value);
    if attempts >= OTP_ALLOWED_ATTEMPTS {
        return Err(AuthError::bad_request(
            "TOO_MANY_ATTEMPTS_REQUEST_NEW_CODE",
            "Too many attempts. Please request a new code.",
        ));
    }
    let matches: bool = stored_otp.as_bytes().ct_eq(code.as_bytes()).into();
    if matches {
        if let Some(row) = &two_factor_row {
            repo::reset_two_factor_failures(&state.pool, &row.id).await?;
        }
        if !user.two_factor_enabled.unwrap_or(false) {
            // Enrolment completion via OTP method.
            let VerifyContext::Session { session, .. } = &ctx else {
                return Err(AuthError::bad_request(
                    "FAILED_TO_CREATE_SESSION",
                    "Failed to create session",
                ));
            };
            let old_token = session.token.clone();
            repo::set_two_factor_enabled(&state.pool, &user.id, true, OffsetDateTime::now_utc())
                .await?;
            crate::mfa::notify(state, &user.email, "mfa-enabled").await;
            // replaceSession: new session cookies, old row deleted.
            let mut updated = user.clone();
            updated.two_factor_enabled = Some(true);
            let mut outcome = create_session(state, &updated, Some(ip), user_agent, true).await?;
            repo::delete_session_by_token(&state.pool, &old_token).await?;
            outcome.body = json!({
                "token": outcome.body["token"].clone(),
                "user": updated.to_json(),
            });
            return Ok(outcome);
        }
        return valid(state, &ctx, trust_device, ip, user_agent).await;
    }
    // Restore with counter+1, original expiry (restoreVerification).
    let now = OffsetDateTime::now_utc();
    let _ = repo::replace_verification(
        &state.pool,
        &identifier,
        &format!("{stored_otp}:{}", attempts + 1),
        consumed.expires_at,
        now,
    )
    .await;
    if let Some(row) = &two_factor_row {
        record_failure(state, row).await?;
    }
    Err(AuthError::unauthorized("INVALID_CODE", "Invalid code"))
}

/// Stored value shape `{otp}:{counter}` (plain storeOTP default);
/// a missing/non-numeric counter reads as 0 (BA parseInt || 0).
fn parse_otp_value(value: &str) -> (String, u32) {
    match value.rsplit_once(':') {
        Some((otp, counter)) => (otp.to_string(), counter.parse().unwrap_or(0)),
        None => (value.to_string(), 0),
    }
}

#[cfg(test)]
#[allow(clippy::panic, clippy::expect_used, clippy::unwrap_used)]
mod tests {
    use super::*;

    #[test]
    fn send_otp_unconfigured_parity_error() {
        let err = send_otp().unwrap_err();
        assert_eq!(err.status, axum::http::StatusCode::BAD_REQUEST);
        assert_eq!(err.code, "OTP_NOT_CONFIGURED");
        assert_eq!(err.message, "otp isn't configured");
    }

    #[test]
    fn otp_value_parse() {
        assert_eq!(parse_otp_value("012345:0"), ("012345".into(), 0));
        assert_eq!(parse_otp_value("012345:4"), ("012345".into(), 4));
        assert_eq!(parse_otp_value("012345"), ("012345".into(), 0));
        assert_eq!(parse_otp_value("012345:x"), ("012345".into(), 0));
    }
}
