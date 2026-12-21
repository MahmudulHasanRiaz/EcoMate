//! Signature primitives: HMAC-SHA256 over RAW body bytes, constant-time
//! comparison, verbatim-secret comparison. Port of Node
//! `courier-manager/webhook-verifier.ts`, `inbox/inbox-state.ts`
//! (`verifyHmacSha256Hex`) and `stores/providers/webhook-crypto.ts`.
//!
//! Invariant: the HMAC input is always the exact bytes the provider
//! signed — never re-serialized JSON (key order/whitespace would break
//! or, worse, coerce verification).

use base64::{Engine as _, engine::general_purpose::STANDARD as BASE64};
use hmac::{Hmac, KeyInit, Mac};
use sha2::{Digest, Sha256};
use subtle::ConstantTimeEq;

use super::errors::WebhookError;

type HmacSha256 = Hmac<Sha256>;

/// HMAC-SHA256 over the concatenation of `parts` (providers sign
/// `prefix + raw_body` shapes: TikTok `t.raw`, custom bridge
/// `deliveryId.timestamp.raw`).
pub fn hmac_sha256(secret: &str, parts: &[&[u8]]) -> [u8; 32] {
    // HMAC accepts keys of any length; new_from_slice cannot fail here.
    let mut mac = match HmacSha256::new_from_slice(secret.as_bytes()) {
        Ok(mac) => mac,
        Err(_) => return [0u8; 32],
    };
    for part in parts {
        mac.update(part);
    }
    mac.finalize().into_bytes().into()
}

/// Lowercase hex encoding (Node `digest('hex')`).
pub fn hex_encode(bytes: &[u8]) -> String {
    const HEX: &[u8; 16] = b"0123456789abcdef";
    let mut out = String::with_capacity(bytes.len() * 2);
    for byte in bytes {
        out.push(HEX[(byte >> 4) as usize] as char);
        out.push(HEX[(byte & 0x0f) as usize] as char);
    }
    out
}

/// Strict hex decode: even length, hex digits only (either case).
fn hex_decode(text: &str) -> Option<Vec<u8>> {
    let bytes = text.as_bytes();
    if bytes.is_empty() || !bytes.len().is_multiple_of(2) {
        return None;
    }
    let nibble = |b: u8| -> Option<u8> {
        match b {
            b'0'..=b'9' => Some(b - b'0'),
            b'a'..=b'f' => Some(b - b'a' + 10),
            b'A'..=b'F' => Some(b - b'A' + 10),
            _ => None,
        }
    };
    let mut out = Vec::with_capacity(bytes.len() / 2);
    for pair in bytes.as_chunks::<2>().0 {
        out.push((nibble(pair[0])? << 4) | nibble(pair[1])?);
    }
    Some(out)
}

/// SHA-256 hex over concatenated parts (delivery/idempotency keys).
pub fn sha256_hex(parts: &[&[u8]]) -> String {
    let mut hasher = Sha256::new();
    for part in parts {
        hasher.update(part);
    }
    hex_encode(&hasher.finalize())
}

/// Constant-time text equality (Node `timingSafeEqualText` /
/// `safeEqualString`): length mismatch is false, never a panic.
pub fn timing_safe_equal_text(a: &str, b: &str) -> bool {
    let (a, b) = (a.as_bytes(), b.as_bytes());
    if a.len() != b.len() {
        return false;
    }
    a.ct_eq(b).into()
}

/// Verify an HMAC-SHA256 hex signature (Meta, TikTok, Steadfast, RedX,
/// custom bridge). Node contract: empty secret fails closed, signature
/// must be exactly 64 hex chars, comparison constant-time on the
/// decoded 32 bytes (case-insensitive hex, as Node lowercases first).
pub fn verify_hmac_sha256_hex(
    secret: &str,
    parts: &[&[u8]],
    provided_hex: Option<&str>,
) -> Result<(), WebhookError> {
    if secret.is_empty() {
        return Err(WebhookError::MissingSecret);
    }
    let provided = provided_hex.filter(|s| !s.is_empty());
    let Some(provided) = provided else {
        return Err(WebhookError::InvalidSignature);
    };
    if provided.len() != 64 {
        return Err(WebhookError::InvalidSignature);
    }
    let Some(provided_bytes) = hex_decode(provided) else {
        return Err(WebhookError::InvalidSignature);
    };
    let expected = hmac_sha256(secret, parts);
    if provided_bytes.ct_eq(&expected).into() {
        Ok(())
    } else {
        Err(WebhookError::InvalidSignature)
    }
}

/// Verify an HMAC-SHA256 base64 signature (WooCommerce
/// `X-WC-Webhook-Signature`, Shopify `X-Shopify-Hmac-Sha256`).
/// Node compares the canonical base64 string constant-time, so
/// non-canonical encodings of the same bytes are rejected here too.
pub fn verify_hmac_sha256_base64(
    secret: &str,
    raw_body: &[u8],
    provided: Option<&str>,
) -> Result<(), WebhookError> {
    if secret.is_empty() {
        return Err(WebhookError::MissingSecret);
    }
    let provided = provided.filter(|s| !s.is_empty());
    let Some(provided) = provided else {
        return Err(WebhookError::InvalidSignature);
    };
    let expected = BASE64.encode(hmac_sha256(secret, &[raw_body]));
    if timing_safe_equal_text(provided, &expected) {
        Ok(())
    } else {
        Err(WebhookError::InvalidSignature)
    }
}

/// Verbatim-secret comparison (Pathao / Carrybee send the
/// merchant-registered secret itself in the header, no HMAC; RedX
/// callback-URL token fallback). Same fail-closed contract.
pub fn verify_verbatim_secret(
    provided: Option<&str>,
    expected_secret: Option<&str>,
) -> Result<(), WebhookError> {
    let Some(expected) = expected_secret.filter(|s| !s.is_empty()) else {
        return Err(WebhookError::MissingSecret);
    };
    let provided = provided.filter(|s| !s.is_empty());
    let Some(provided) = provided else {
        return Err(WebhookError::InvalidSignature);
    };
    if timing_safe_equal_text(provided, expected) {
        Ok(())
    } else {
        Err(WebhookError::InvalidSignature)
    }
}

/// Replay-window check, epoch-seconds header (Node `isTimestampFresh`:
/// missing/unparseable is invalid; `|now - ts| <= window`).
pub fn is_timestamp_fresh(timestamp_header: Option<&str>, now_ms: i64, window_ms: i64) -> bool {
    let Some(ts) = timestamp_header.and_then(|v| v.parse::<f64>().ok()) else {
        return false;
    };
    if !ts.is_finite() {
        return false;
    }
    (now_ms as f64 - ts * 1000.0).abs() <= window_ms as f64
}
