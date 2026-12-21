//! Signed-cookie + cookieCache-compact formats (better-call 1.4.6,
//! better-auth 1.7.30 `cookies/index`).
//!
//! Signed cookie wire value: `encodeURIComponent(value + "." +
//! base64std(HMAC-SHA256(secret, value)))`. The session token itself is
//! `generateId(32)` over `a-zA-Z0-9`.
//!
//! cookieCache `compact`: `base64url_nopad(JSON{session, expiresAt,
//! signature})` where `signature = base64url_nopad(HMAC-SHA256(secret,
//! JSON{...sessionData, expiresAt}))` and sessionData is
//! `{session, user, updatedAt, version}` in that insertion order.
//! Verification must re-serialize in JS insertion order — callers pass
//! the exact sign-input string they parsed, never a reordered map.

use base64::engine::general_purpose::URL_SAFE_NO_PAD as BASE64URL_NOPAD;
use base64::{Engine as _, engine::general_purpose::STANDARD as BASE64};
use hmac::{Hmac, KeyInit, Mac};
use sha2::Sha256;
use subtle::ConstantTimeEq;

use super::errors::FormatError;

type HmacSha256 = Hmac<Sha256>;

fn hmac_sha256(secret: &str, data: &[u8]) -> Result<Vec<u8>, FormatError> {
    let mut mac = HmacSha256::new_from_slice(secret.as_bytes())
        .map_err(|_| FormatError::SignatureMismatch)?;
    mac.update(data);
    Ok(mac.finalize().into_bytes().to_vec())
}

/// Sign a cookie value the better-call way (before percent-encoding).
pub fn sign_cookie_value(value: &str, secret: &str) -> Result<String, FormatError> {
    let sig = BASE64.encode(hmac_sha256(secret, value.as_bytes())?);
    Ok(format!("{value}.{sig}"))
}

/// Verify a signed cookie value (already percent-decoded) and return the
/// inner value. Split is on the **last** `.` (values may contain dots;
/// base64 standard alphabet never does... except padding `=`).
pub fn verify_signed_cookie_value(raw: &str, secret: &str) -> Result<String, FormatError> {
    let (value, sig_b64) = raw.rsplit_once('.').ok_or(FormatError::MissingSignature)?;
    let expected = hmac_sha256(secret, value.as_bytes())?;
    let provided = BASE64
        .decode(sig_b64)
        .map_err(|_| FormatError::InvalidEncoding)?;
    if provided.len() != expected.len() || !bool::from(provided.ct_eq(&expected)) {
        return Err(FormatError::SignatureMismatch);
    }
    Ok(value.to_string())
}

/// cookieCache compact signature over the exact JS sign-input string.
pub fn cookie_cache_signature(sign_input_json: &str, secret: &str) -> Result<String, FormatError> {
    Ok(BASE64URL_NOPAD.encode(hmac_sha256(secret, sign_input_json.as_bytes())?))
}

/// Verify a cookieCache compact signature (constant time on raw bytes).
pub fn verify_cookie_cache_signature(
    sign_input_json: &str,
    signature_b64url_nopad: &str,
    secret: &str,
) -> Result<bool, FormatError> {
    let expected = hmac_sha256(secret, sign_input_json.as_bytes())?;
    let provided = BASE64URL_NOPAD
        .decode(signature_b64url_nopad)
        .map_err(|_| FormatError::InvalidEncoding)?;
    Ok(provided.len() == expected.len() && bool::from(provided.ct_eq(&expected)))
}

/// Trust-device token: `base64url_nopad(HMAC-SHA256(secret,
/// "{userId}!{trustIdentifier}"))`; the signed-cookie inner value is
/// `"{token}!{trustIdentifier}"`.
pub fn trust_device_token(
    user_id: &str,
    trust_identifier: &str,
    secret: &str,
) -> Result<String, FormatError> {
    let input = format!("{user_id}!{trust_identifier}");
    Ok(BASE64URL_NOPAD.encode(hmac_sha256(secret, input.as_bytes())?))
}
