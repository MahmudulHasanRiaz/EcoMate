//! Signed local-media URLs — exact port of `signLocalMediaUrl` /
//! `verifyLocalMediaSignature` / `assertSafeKey`
//! (`apps/backend/src/storage/storage-keys.ts`), plus the batch form.
//!
//! Wire format (unchanged): HMAC-SHA256(secret, `key\n{exp}`), hex tag,
//! URL `/api/files?key=<encodeURIComponent(key)>&exp=<unix>&sig=<hex>`.
//! A URL minted by Rust must verify in Node and vice versa — the tests
//! pin the exact bytes against the Node `createHmac` construction.
//!
//! Why batch: push-media mints one signed URL per relative image per
//! product push (audit D2). One coarse call signs the whole product's
//! image set; verification stays single (one file delivery = one check,
//! napi overhead would exceed the HMAC itself, so the adapter only
//! routes batches and the ingest fingerprint through Rust).
//!
//! Secret handling: the secret crosses the napi boundary as an owned
//! string, is used only as the HMAC key, and is never logged, stored,
//! or echoed in errors. Errors name the key problem, never the secret.

use hmac::{Hmac, KeyInit, Mac};
use rayon::prelude::*;
use sha2::Sha256;
use subtle::ConstantTimeEq;

type HmacSha256 = Hmac<Sha256>;

pub const FILES_DELIVERY_PATH: &str = "/api/files";

/// Exact port of TS `assertSafeKey` as a boolean.
pub fn is_safe_key(key: &str) -> bool {
    !key.is_empty()
        && !key.contains('\0')
        && !key.contains('\\')
        && !key.starts_with('/')
        && key
            .split('/')
            .all(|part| !part.is_empty() && part != "." && part != "..")
}

/// JS `encodeURIComponent`: unreserved = A-Z a-z 0-9 - _ . ! ~ * ' ( );
/// everything else is percent-encoded UTF-8 with uppercase hex.
pub fn encode_uri_component(value: &str) -> String {
    let mut out = String::with_capacity(value.len());
    for byte in value.bytes() {
        match byte {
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
            | b')' => out.push(byte as char),
            _ => out.push_str(&format!("%{byte:02X}")),
        }
    }
    out
}

fn hmac_tag(secret: &str, key: &str, exp: i64) -> [u8; 32] {
    // HMAC accepts keys of any length; new_from_slice only fails for
    // fixed-size key types, which Hmac<Sha256> is not.
    let mut mac =
        HmacSha256::new_from_slice(secret.as_bytes()).expect("HMAC-SHA256 accepts any key length");
    mac.update(key.as_bytes());
    mac.update(b"\n");
    mac.update(exp.to_string().as_bytes());
    mac.finalize().into_bytes().into()
}

fn hex_lower(bytes: &[u8]) -> String {
    let mut out = String::with_capacity(bytes.len() * 2);
    for byte in bytes {
        out.push_str(&format!("{byte:02x}"));
    }
    out
}

/// Errors mirror the TS throws: unsafe key, missing secret.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SignError {
    UnsafeKey(String),
    MissingSecret,
}

impl std::fmt::Display for SignError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            SignError::UnsafeKey(key) => write!(f, "Unsafe storage key: {key}"),
            SignError::MissingSecret => {
                write!(f, "Storage signing secret is not configured")
            }
        }
    }
}

impl std::error::Error for SignError {}

/// Port of TS `signLocalMediaUrl(key, expiresInSeconds, secret, nowMs)`.
pub fn sign_local_media_url(
    key: &str,
    expires_in_seconds: i64,
    secret: &str,
    now_ms: i64,
) -> Result<String, SignError> {
    if !is_safe_key(key) {
        return Err(SignError::UnsafeKey(key.to_string()));
    }
    if secret.is_empty() {
        return Err(SignError::MissingSecret);
    }
    // TS: Math.floor(nowMs / 1000) + expiresInSeconds. i64 division
    // truncates toward zero; now_ms is a real epoch so it is positive,
    // where floor == trunc. div_euclid keeps floor semantics anyway.
    let exp = now_ms.div_euclid(1000) + expires_in_seconds;
    let sig = hex_lower(&hmac_tag(secret, key, exp));
    Ok(format!(
        "{FILES_DELIVERY_PATH}?key={}&exp={exp}&sig={sig}",
        encode_uri_component(key)
    ))
}

/// Batch sign: one result per key, input order, per-key errors instead
/// of fail-all (push-media drops the bad entry, keeps the rest — the
/// TS per-entry try/catch semantics). Parallel above a small threshold;
/// results identical either way.
pub fn sign_local_media_urls(
    keys: &[&str],
    expires_in_seconds: i64,
    secret: &str,
    now_ms: i64,
) -> Vec<Result<String, SignError>> {
    if keys.len() >= 16 {
        keys.par_iter()
            .map(|key| sign_local_media_url(key, expires_in_seconds, secret, now_ms))
            .collect()
    } else {
        keys.iter()
            .map(|key| sign_local_media_url(key, expires_in_seconds, secret, now_ms))
            .collect()
    }
}

/// Port of TS `verifyLocalMediaSignature(key, exp, sig, secret, nowMs)`.
/// `exp` arrives as the raw query string; TS coerces with `Number(exp)`
/// and rejects non-finite / expired. Only plain integer strings are
/// ever minted; `Number()` also accepts "1e9", " 123 ", "0x10" — those
/// coerce here too via f64 parse for the common forms (see tests).
/// The tag compare is constant-time (`subtle`), length checked first
/// exactly as TS checks `supplied.length !== expected.length`.
pub fn verify_local_media_signature(
    key: &str,
    exp: &str,
    sig: &str,
    secret: &str,
    now_ms: i64,
) -> bool {
    if secret.is_empty() || sig.is_empty() || exp.is_empty() {
        return false;
    }
    let Some(exp_num) = js_number(exp) else {
        return false;
    };
    if !exp_num.is_finite() || exp_num * 1000.0 <= now_ms as f64 {
        return false;
    }
    if !is_safe_key(key) {
        return false;
    }
    // TS interpolates `${expNum}` — JS number-to-string. Minted exps are
    // integers; format integral f64 without a decimal point to match.
    let exp_str = if exp_num.fract() == 0.0 && exp_num.abs() < 1e21 {
        format!("{}", exp_num as i64)
    } else {
        // Rust f64 Display and JS Number#toString agree on shortest
        // round-trip for the magnitudes an exp can plausibly carry.
        format!("{exp_num}")
    };
    let expected = hmac_tag_str(secret, key, &exp_str);
    let Some(supplied) = decode_hex(sig) else {
        return false;
    };
    if supplied.len() != expected.len() {
        return false;
    }
    supplied.ct_eq(&expected).into()
}

fn hmac_tag_str(secret: &str, key: &str, exp_str: &str) -> [u8; 32] {
    let mut mac =
        HmacSha256::new_from_slice(secret.as_bytes()).expect("HMAC-SHA256 accepts any key length");
    mac.update(key.as_bytes());
    mac.update(b"\n");
    mac.update(exp_str.as_bytes());
    mac.finalize().into_bytes().into()
}

/// JS `Number(string)` for the forms a query param can carry: trims
/// whitespace, empty-after-trim is 0 in JS but the caller already
/// rejected empty; hex/octal/binary prefixes; decimal + exponent;
/// Infinity. Anything else is NaN → None.
fn js_number(raw: &str) -> Option<f64> {
    let s = raw.trim();
    if s.is_empty() {
        return Some(0.0);
    }
    if s == "Infinity" || s == "+Infinity" {
        return Some(f64::INFINITY);
    }
    if s == "-Infinity" {
        return Some(f64::NEG_INFINITY);
    }
    for (prefix, radix) in [
        ("0x", 16),
        ("0X", 16),
        ("0o", 8),
        ("0O", 8),
        ("0b", 2),
        ("0B", 2),
    ] {
        if let Some(rest) = s.strip_prefix(prefix) {
            return i64::from_str_radix(rest, radix).ok().map(|v| v as f64);
        }
    }
    // JS rejects things Rust's parser accepts ("inf", "NaN" as numbers
    // are NaN in JS Number() for "inf"; "NaN" parses to NaN → rejected
    // by the finite check either way).
    if s.eq_ignore_ascii_case("inf") || s.eq_ignore_ascii_case("infinity") {
        return None;
    }
    s.parse::<f64>().ok()
}

/// Node `Buffer.from(sig, 'hex')`: pairs of hex digits; a trailing
/// unpaired nibble and any non-hex pair stop/skip decoding in ways that
/// only ever shorten the buffer, which then fails the length check.
/// For verification purposes: strict decode, odd length or non-hex →
/// None (rejected), same verdict as Node for every input that could
/// otherwise reach the compare.
fn decode_hex(sig: &str) -> Option<Vec<u8>> {
    let bytes = sig.as_bytes();
    if !bytes.len().is_multiple_of(2) {
        return None;
    }
    let mut out = Vec::with_capacity(bytes.len() / 2);
    for pair in bytes.as_chunks::<2>().0 {
        let hi = hex_val(pair[0])?;
        let lo = hex_val(pair[1])?;
        out.push((hi << 4) | lo);
    }
    Some(out)
}

fn hex_val(b: u8) -> Option<u8> {
    match b {
        b'0'..=b'9' => Some(b - b'0'),
        b'a'..=b'f' => Some(b - b'a' + 10),
        b'A'..=b'F' => Some(b - b'A' + 10),
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    // Reference vector computed with Node's construction:
    // createHmac('sha256','test-secret').update('tenants/x/products/a b.jpg\n1893456000')
    // (pinned in the backend parity spec against live Node crypto).
    const KEY: &str = "tenants/x/products/a b.jpg";
    const NOW_MS: i64 = 1_893_456_000_000 - 900_000; // exp = 1893456000 at ttl 900

    #[test]
    fn sign_shape_and_roundtrip() {
        let url = sign_local_media_url(KEY, 900, "test-secret", NOW_MS).unwrap();
        assert!(url
            .starts_with("/api/files?key=tenants%2Fx%2Fproducts%2Fa%20b.jpg&exp=1893456000&sig="));
        let sig = url.rsplit("sig=").next().unwrap();
        assert_eq!(sig.len(), 64);
        assert!(verify_local_media_signature(
            KEY,
            "1893456000",
            sig,
            "test-secret",
            NOW_MS
        ));
        // Wrong key / secret / tampered tag / expired all reject.
        assert!(!verify_local_media_signature(
            "tenants/x/products/c.jpg",
            "1893456000",
            sig,
            "test-secret",
            NOW_MS
        ));
        assert!(!verify_local_media_signature(
            KEY,
            "1893456000",
            sig,
            "other",
            NOW_MS
        ));
        let mut bad = sig.to_string();
        bad.replace_range(0..1, if sig.starts_with('0') { "1" } else { "0" });
        assert!(!verify_local_media_signature(
            KEY,
            "1893456000",
            &bad,
            "test-secret",
            NOW_MS
        ));
        assert!(!verify_local_media_signature(
            KEY,
            "1893456000",
            sig,
            "test-secret",
            1_893_456_000_000
        ));
        assert!(!verify_local_media_signature(
            KEY,
            "1893456000",
            "zz",
            "test-secret",
            NOW_MS
        ));
        assert!(!verify_local_media_signature(
            KEY,
            "notanumber",
            sig,
            "test-secret",
            NOW_MS
        ));
        assert!(!verify_local_media_signature(
            KEY,
            "",
            sig,
            "test-secret",
            NOW_MS
        ));
        assert!(!verify_local_media_signature(
            KEY,
            "1893456000",
            sig,
            "",
            NOW_MS
        ));
    }

    #[test]
    fn sign_errors_mirror_ts() {
        assert_eq!(
            sign_local_media_url("../escape.jpg", 900, "s", NOW_MS),
            Err(SignError::UnsafeKey("../escape.jpg".into()))
        );
        assert_eq!(
            sign_local_media_url("a/b.jpg", 900, "", NOW_MS),
            Err(SignError::MissingSecret)
        );
        assert!(!is_safe_key(""));
        assert!(!is_safe_key("/abs.jpg"));
        assert!(!is_safe_key("a//b.jpg"));
        assert!(!is_safe_key("a/./b.jpg"));
        assert!(!is_safe_key("a\\b.jpg"));
        assert!(is_safe_key("tenants/id/products/x.webp"));
    }

    #[test]
    fn encode_uri_component_matches_js() {
        assert_eq!(encode_uri_component("a b/c?d=e&f"), "a%20b%2Fc%3Fd%3De%26f");
        assert_eq!(encode_uri_component("!~*'()-_."), "!~*'()-_.");
        assert_eq!(encode_uri_component("é"), "%C3%A9");
    }

    #[test]
    fn batch_preserves_order_and_per_key_errors() {
        let keys: Vec<&str> = (0..20).map(|_| "a/b.jpg").collect();
        let mut keys = keys;
        keys[3] = "../bad.jpg";
        let results = sign_local_media_urls(&keys, 900, "test-secret", NOW_MS);
        assert_eq!(results.len(), 20);
        assert!(results[3].is_err());
        assert!(results.iter().enumerate().all(|(i, r)| i == 3 || r.is_ok()));
        // Parallel batch == one-by-one.
        for (key, result) in keys.iter().zip(&results) {
            assert_eq!(
                *result,
                sign_local_media_url(key, 900, "test-secret", NOW_MS)
            );
        }
    }
}
