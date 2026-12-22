//! Browser trust challenge (Node TrustTierService
//! createBrowserTrustToken): { token: "<tsB36>.<nonce>.<hmac>" },
//! ts = unix seconds base36, nonce = 12 random bytes base64url,
//! hmac = HMAC-SHA256(secret, "<tsB36>.<nonce>") base64url.
//! Secret resolution mirrors Node constructor order:
//! RATE_LIMIT_COOKIE_SECRET, else HMAC(JWT_SECRET,
//! "rate-limit-cookie-secret:v1") hex, else production = error
//! (Node throws at boot; here the route 500s — boot-time refusal
//! belongs to the bin lane), else an ephemeral per-process secret.
use axum::Json;
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use ecomate_domain::inbox::base64url_encode;
use hmac::{Hmac, KeyInit, Mac};
use serde_json::json;
use std::sync::OnceLock;

fn hmac_sha256(key: &[u8], message: &[u8]) -> Vec<u8> {
    // HMAC accepts any key length; the Err arm is unreachable.
    let Ok(mut mac) = Hmac::<sha2::Sha256>::new_from_slice(key) else {
        return Vec::new();
    };
    mac.update(message);
    mac.finalize().into_bytes().to_vec()
}

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

/// Resolved once per process, as Node resolves in the constructor.
fn cookie_secret() -> Option<&'static str> {
    static SECRET: OnceLock<Option<String>> = OnceLock::new();
    SECRET
        .get_or_init(|| {
            if let Ok(configured) = std::env::var("RATE_LIMIT_COOKIE_SECRET")
                && !configured.trim().is_empty()
            {
                return Some(configured);
            }
            if let Ok(jwt_secret) = std::env::var("JWT_SECRET")
                && !jwt_secret.trim().is_empty()
            {
                return Some(hex(&hmac_sha256(
                    jwt_secret.as_bytes(),
                    b"rate-limit-cookie-secret:v1",
                )));
            }
            if std::env::var("NODE_ENV").as_deref() == Ok("production") {
                tracing::error!(
                    "RATE_LIMIT_COOKIE_SECRET (or JWT_SECRET to derive it \
                     from) is required in production"
                );
                return None;
            }
            tracing::warn!(
                "No RATE_LIMIT_COOKIE_SECRET/JWT_SECRET set; using an \
                 ephemeral dev-only rate-limit cookie secret"
            );
            let mut bytes = Vec::with_capacity(32);
            bytes.extend_from_slice(uuid::Uuid::new_v4().as_bytes());
            bytes.extend_from_slice(uuid::Uuid::new_v4().as_bytes());
            Some(hex(&bytes))
        })
        .as_deref()
}

/// JS Number.toString(36) for a non-negative integer.
fn to_base36(mut n: u64) -> String {
    if n == 0 {
        return "0".to_string();
    }
    let mut digits = Vec::new();
    while n > 0 {
        let d = (n % 36) as u8;
        digits.push(if d < 10 { b'0' + d } else { b'a' + d - 10 });
        n /= 36;
    }
    digits.reverse();
    String::from_utf8(digits).unwrap_or_default()
}

fn create_browser_trust_token(secret: &str, now_secs: u64, nonce: &[u8]) -> String {
    let timestamp = to_base36(now_secs);
    let nonce = base64url_encode(nonce);
    let payload = format!("{timestamp}.{nonce}");
    let sig = base64url_encode(&hmac_sha256(secret.as_bytes(), payload.as_bytes()));
    format!("{payload}.{sig}")
}

pub async fn browser_check() -> Response {
    let Some(secret) = cookie_secret() else {
        return (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(json!({
                "statusCode": 500,
                "message": "Internal server error",
            })),
        )
            .into_response();
    };
    let now_secs = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    let nonce = uuid::Uuid::new_v4();
    let token = create_browser_trust_token(secret, now_secs, &nonce.as_bytes()[..12]);
    Json(json!({"token": token})).into_response()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn base36_matches_js() {
        assert_eq!(to_base36(0), "0");
        assert_eq!(to_base36(35), "z");
        assert_eq!(to_base36(36), "10");
        // 2026-12-22-ish epoch seconds, JS (1766380800).toString(36)
        assert_eq!(to_base36(1_766_380_800), "t7no5c");
    }

    #[test]
    fn token_shape_and_signature() {
        let token = create_browser_trust_token("s3cret", 1_766_380_800, &[7u8; 12]);
        let parts: Vec<&str> = token.split('.').collect();
        assert_eq!(parts.len(), 3);
        assert_eq!(parts[0], "t7no5c");
        assert_eq!(parts[1].len(), 16); // 12 bytes base64url, no padding
        let expected = base64url_encode(&hmac_sha256(
            b"s3cret",
            format!("{}.{}", parts[0], parts[1]).as_bytes(),
        ));
        assert_eq!(parts[2], expected);
    }
}
