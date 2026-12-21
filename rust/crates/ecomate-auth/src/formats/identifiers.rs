//! Verification-row identifier/value formats (1.7.30 dist evidence).
//! All rows live in the `verification` table: identifier + value +
//! expiresAt. Attempt counters ride inside `value` after the last `:`.

/// Email OTP: identifier `{type}-otp-{email}`, type one of
/// `sign-in` / `email-verification` / `forget-password`.
/// Value: `{storedOtp}:{attempts}` where storedOtp is plaintext,
/// symmetric-encrypted hex, or `base64url_nopad(SHA-256(otp))`
/// depending on `storeOTP` config (BA default: plaintext).
pub fn email_otp_identifier(kind: &str, email: &str) -> String {
    format!("{kind}-otp-{email}")
}

/// Phone OTP: identifier `phone-number-otp-{phone}`, value
/// `{code}:{attempts}` — PLAINTEXT in 1.7.30 (no storeOTP option).
pub fn phone_otp_identifier(phone: &str) -> String {
    format!("phone-number-otp-{phone}")
}

/// Phone password reset identifier.
pub fn phone_reset_identifier(phone: &str) -> String {
    format!("phone-number-reset-{phone}")
}

/// Email password reset: identifier `reset-password:{token}`,
/// token = `generateId(24)` over `a-zA-Z0-9`, value = user id.
pub fn reset_password_identifier(token: &str) -> String {
    format!("reset-password:{token}")
}

/// Two-factor challenge: identifier `2fa-{generateRandomString(20)}`
/// (alphabet `a-z0-9A-Z-_`), value = user id; attempts row identifier
/// `2fa-attempts-{identifier}`, value = decimal count string.
/// The `better-auth.two_factor` signed cookie carries the identifier.
pub fn two_factor_attempts_identifier(identifier: &str) -> String {
    format!("2fa-attempts-{identifier}")
}

/// Trust device: identifier `trust-device-{generateRandomString(32)}`,
/// value = user id, expiry = now + 2592000 s.
pub fn trust_device_identifier(random32: &str) -> String {
    format!("trust-device-{random32}")
}

/// Split an OTP verification value at the last `:` into
/// `(stored_otp, attempts)`; no colon means attempts 0 (BA
/// `splitAtLastColon` + `parseVerificationAttempts` semantics:
/// non-positive/non-integer attempts count as 0).
pub fn split_otp_value(value: &str) -> (&str, u32) {
    match value.rsplit_once(':') {
        Some((stored, attempts)) => (stored, attempts.parse().unwrap_or(0)),
        None => (value, 0),
    }
}
