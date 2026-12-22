//! Email-verification token: HS256 JWT (better-auth 1.7.30
//! `crypto/jwt.signJWT` + `api/routes/email-verification`).
//!
//! Pinned from dist: header exactly `{"alg":"HS256"}`, payload
//! `{email (lowercased), updateTo? (lowercased), userId?, requestType?,
//! iat, exp}` with `exp = floor(now/1000) + expiresIn` (EcoMate
//! configures 86400 s). Key = raw `BETTER_AUTH_SECRET` UTF-8 bytes.
//! Verify: jose `jwtVerify` with `algorithms:["HS256"]`, no clock
//! tolerance; expiry is a distinct error (`TOKEN_EXPIRED`) from any
//! other failure (`INVALID_TOKEN`).

use base64::Engine as _;
use base64::engine::general_purpose::URL_SAFE_NO_PAD as BASE64URL_NOPAD;
use hmac::{Hmac, KeyInit, Mac};
use serde_json::{Value, json};
use sha2::Sha256;
use subtle::ConstantTimeEq;

use super::errors::FormatError;

type HmacSha256 = Hmac<Sha256>;

/// Parsed email-verification JWT payload.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct EmailVerificationClaims {
    /// Lowercased email the token was minted for.
    pub email: String,
    /// Change-email target, when present.
    pub update_to: Option<String>,
    /// Bound user id, when present (all EcoMate-minted tokens).
    pub user_id: Option<String>,
    /// `change-email-confirmation` / `change-email-verification`.
    pub request_type: Option<String>,
}

/// Why a verification JWT failed — BA maps these to distinct codes.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum JwtError {
    /// Signature valid but `exp` in the past (`TOKEN_EXPIRED`).
    Expired,
    /// Anything else (`INVALID_TOKEN`).
    Invalid,
}

fn sign(secret: &str, signing_input: &str) -> Result<Vec<u8>, FormatError> {
    let mut mac = HmacSha256::new_from_slice(secret.as_bytes())
        .map_err(|_| FormatError::SignatureMismatch)?;
    mac.update(signing_input.as_bytes());
    Ok(mac.finalize().into_bytes().to_vec())
}

/// Mint a verification token exactly as `createEmailVerificationToken`.
/// `now_secs`/`expires_in_secs` explicit for golden vectors.
pub fn create_email_verification_token(
    secret: &str,
    email: &str,
    update_to: Option<&str>,
    user_id: Option<&str>,
    request_type: Option<&str>,
    now_secs: i64,
    expires_in_secs: i64,
) -> Result<String, FormatError> {
    // JS object insertion order: email, updateTo, ...extra, iat, exp.
    // serde_json preserve_order is not assumed; build the string.
    let mut payload = format!("{{\"email\":{}", json!(email.to_lowercase()));
    if let Some(update_to) = update_to {
        payload.push_str(&format!(
            ",\"updateTo\":{}",
            json!(update_to.to_lowercase())
        ));
    }
    if let Some(request_type) = request_type {
        payload.push_str(&format!(",\"requestType\":{}", json!(request_type)));
    }
    if let Some(user_id) = user_id {
        payload.push_str(&format!(",\"userId\":{}", json!(user_id)));
    }
    payload.push_str(&format!(
        ",\"iat\":{now_secs},\"exp\":{}}}",
        now_secs + expires_in_secs
    ));
    let header = BASE64URL_NOPAD.encode(b"{\"alg\":\"HS256\"}");
    let body = BASE64URL_NOPAD.encode(payload.as_bytes());
    let signing_input = format!("{header}.{body}");
    let signature = BASE64URL_NOPAD.encode(sign(secret, &signing_input)?);
    Ok(format!("{signing_input}.{signature}"))
}

/// Verify a verification token (jose HS256 semantics: signature first,
/// then `exp`; `nbf`/`iat` not enforced beyond presence of numbers).
pub fn verify_email_verification_token(
    secret: &str,
    token: &str,
    now_secs: i64,
) -> Result<EmailVerificationClaims, JwtError> {
    let mut parts = token.split('.');
    let (Some(header), Some(body), Some(signature), None) =
        (parts.next(), parts.next(), parts.next(), parts.next())
    else {
        return Err(JwtError::Invalid);
    };
    let header_json: Value = BASE64URL_NOPAD
        .decode(header)
        .ok()
        .and_then(|b| serde_json::from_slice(&b).ok())
        .ok_or(JwtError::Invalid)?;
    if header_json.get("alg").and_then(Value::as_str) != Some("HS256") {
        return Err(JwtError::Invalid);
    }
    let expected = sign(secret, &format!("{header}.{body}")).map_err(|_| JwtError::Invalid)?;
    let provided = BASE64URL_NOPAD
        .decode(signature)
        .map_err(|_| JwtError::Invalid)?;
    if provided.len() != expected.len() || !bool::from(provided.ct_eq(&expected)) {
        return Err(JwtError::Invalid);
    }
    let payload: Value = BASE64URL_NOPAD
        .decode(body)
        .ok()
        .and_then(|b| serde_json::from_slice(&b).ok())
        .ok_or(JwtError::Invalid)?;
    let exp = payload
        .get("exp")
        .and_then(Value::as_i64)
        .ok_or(JwtError::Invalid)?;
    if exp <= now_secs {
        return Err(JwtError::Expired);
    }
    let email = payload
        .get("email")
        .and_then(Value::as_str)
        .filter(|e| e.contains('@'))
        .ok_or(JwtError::Invalid)?
        .to_string();
    let opt = |key: &str| payload.get(key).and_then(Value::as_str).map(str::to_string);
    Ok(EmailVerificationClaims {
        email,
        update_to: opt("updateTo"),
        user_id: opt("userId"),
        request_type: opt("requestType"),
    })
}
