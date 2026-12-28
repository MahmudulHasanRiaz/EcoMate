//! Signed inbox tokens (Node `inbox-state.ts`): visitor token
//! (30d), socket ticket (60s). Format:
//! `base64url(JSON).base64url(HMAC-SHA256(secret, body))`, secret
//! chain OAUTH_STATE_SECRET -> APP_ENCRYPTION_KEY ->
//! LICENSE_ENCRYPTION_KEY, fail-closed when unset.

use ecomate_domain::inbox::{base64url_decode, base64url_encode};
use hmac::{Hmac, KeyInit, Mac};
use serde_json::{Value, json};
use sha2::Sha256;

type HmacSha256 = Hmac<Sha256>;

pub const VISITOR_TOKEN_TTL_MS: i64 = 30 * 24 * 60 * 60 * 1000;
pub const SOCKET_TICKET_TTL_MS: i64 = 60 * 1000;

fn secret() -> Option<String> {
    for key in [
        "OAUTH_STATE_SECRET",
        "APP_ENCRYPTION_KEY",
        "LICENSE_ENCRYPTION_KEY",
    ] {
        if let Ok(v) = std::env::var(key)
            && !v.trim().is_empty()
        {
            return Some(v);
        }
    }
    None
}

fn sign_with(secret: &str, payload: &Value) -> String {
    let body = base64url_encode(payload.to_string().as_bytes());
    // HMAC accepts keys of any length; empty-secret fallback is
    // unreachable in practice but keeps sign total.
    let mut mac = match HmacSha256::new_from_slice(secret.as_bytes()) {
        Ok(mac) => mac,
        Err(_) => match HmacSha256::new_from_slice(b"") {
            Ok(mac) => mac,
            Err(_) => return format!("{body}."),
        },
    };
    mac.update(body.as_bytes());
    let sig = base64url_encode(&mac.finalize().into_bytes());
    format!("{body}.{sig}")
}

fn verify_with(secret: &str, token: &str, kind: &str, now_ms: i64) -> Option<Value> {
    let (body, sig) = token.split_once('.')?;
    if body.is_empty() || sig.is_empty() {
        return None;
    }
    let mut mac = HmacSha256::new_from_slice(secret.as_bytes()).ok()?;
    mac.update(body.as_bytes());
    let expected = base64url_encode(&mac.finalize().into_bytes());
    let (a, b) = (sig.as_bytes(), expected.as_bytes());
    if a.len() != b.len() {
        return None;
    }
    let mut diff = 0u8;
    for i in 0..a.len() {
        diff |= a[i] ^ b[i];
    }
    if diff != 0 {
        return None;
    }
    let raw = base64url_decode(body)?;
    let payload: Value = serde_json::from_slice(&raw).ok()?;
    if payload["kind"].as_str() != Some(kind) {
        return None;
    }
    let exp = payload["exp"].as_i64()?;
    if exp < now_ms {
        return None;
    }
    Some(payload)
}

pub fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

fn require_secret() -> Result<String, String> {
    secret().ok_or_else(|| {
        "OAUTH_STATE_SECRET / APP_ENCRYPTION_KEY is not configured; inbox tokens cannot be signed"
            .to_string()
    })
}

/// Node `signVisitorToken`; Err = secret unconfigured (fail closed).
pub fn sign_visitor_token(
    tenant_id: &str,
    conversation_id: &str,
    visitor_id: &str,
    // Phase 7: resolved EcoMate Website claim (server-side
    // host resolution only, never client-supplied). None =
    // legacy/internal start, token shape unchanged.
    website_id: Option<&str>,
) -> Result<String, String> {
    let mut payload = json!({
        "kind": "inbox-visitor",
        "tenantId": tenant_id,
        "conversationId": conversation_id,
        "visitorId": visitor_id,
        "exp": now_ms() + VISITOR_TOKEN_TTL_MS,
    });
    if let Some(w) = website_id {
        payload["websiteId"] = json!(w);
    }
    Ok(sign_with(&require_secret()?, &payload))
}

/// Node `verifyVisitorToken` -> payload or None.
pub fn verify_visitor_token(token: &str) -> Option<Value> {
    verify_with(&secret()?, token, "inbox-visitor", now_ms())
}

/// Node `signInboxSocketTicket` (visitor actor).
pub fn sign_visitor_socket_ticket(
    tenant_id: &str,
    conversation_id: &str,
) -> Result<String, String> {
    Ok(sign_with(
        &require_secret()?,
        &json!({
            "kind": "inbox-socket",
            "tenantId": tenant_id,
            "actor": "visitor",
            "conversationId": conversation_id,
            "nonce": uuid::Uuid::new_v4().to_string(),
            "exp": now_ms() + SOCKET_TICKET_TTL_MS,
        }),
    ))
}

/// Header text: %-encoded UTF-8 accepted (Node decodeHeaderText).
pub fn decode_header_text(value: &str) -> String {
    if !value.contains('%') {
        return value.to_string();
    }
    let bytes = value.as_bytes();
    let mut out: Vec<u8> = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%'
            && i + 2 < bytes.len()
            && let Ok(hex) = std::str::from_utf8(&bytes[i + 1..i + 3])
            && let Ok(byte) = u8::from_str_radix(hex, 16)
        {
            out.push(byte);
            i += 3;
        } else {
            out.push(bytes[i]);
            i += 1;
        }
    }
    String::from_utf8(out).unwrap_or_else(|_| value.to_string())
}

/// Node splitName: first word / rest, 'Operator' fallbacks.
pub fn split_name(name: &str) -> (String, String) {
    let parts: Vec<&str> = name.split_whitespace().collect();
    let first = parts.first().copied().unwrap_or("Operator").to_string();
    let last = if parts.len() > 1 {
        parts[1..].join(" ")
    } else {
        "Operator".to_string()
    };
    (first, last)
}

/// JS String.slice(0, n) approximated by chars.
pub fn slice_chars(s: &str, n: usize) -> String {
    s.chars().take(n).collect()
}

#[cfg(test)]
#[allow(clippy::expect_used, clippy::panic, clippy::unwrap_used)]
mod tests {
    use super::*;

    #[test]
    fn visitor_token_round_trip_and_tamper() {
        let secret = "test-secret";
        let token = sign_with(
            secret,
            &json!({"kind":"inbox-visitor","tenantId":"t1","conversationId":"c1","visitorId":"v1","exp": now_ms()+1000}),
        );
        let payload =
            verify_with(secret, &token, "inbox-visitor", now_ms()).expect("valid token verifies");
        assert_eq!(payload["tenantId"], "t1");
        assert!(verify_with(secret, &token, "inbox-socket", now_ms()).is_none());
        let tampered = format!("{token}x");
        assert!(verify_with(secret, &tampered, "inbox-visitor", now_ms()).is_none());
        assert!(verify_with("other", &token, "inbox-visitor", now_ms()).is_none());
    }

    #[test]
    fn expired_token_rejected() {
        let token = sign_with("s", &json!({"kind":"inbox-visitor","exp": now_ms()-1}));
        assert!(verify_with("s", &token, "inbox-visitor", now_ms()).is_none());
    }

    #[test]
    fn header_decode_and_split() {
        assert_eq!(decode_header_text("plain"), "plain");
        assert_eq!(decode_header_text("%E0%A6%AC%E0%A6%B8"), "বস");
        assert_eq!(
            split_name("Abdul Karim Khan"),
            ("Abdul".into(), "Karim Khan".into())
        );
        assert_eq!(split_name(""), ("Operator".into(), "Operator".into()));
    }
}
