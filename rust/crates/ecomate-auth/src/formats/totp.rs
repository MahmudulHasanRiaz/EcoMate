//! TOTP (`@better-auth/utils@0.5.2` otp + two-factor plugin 1.7.30).
//! Generated secret: `generateRandomString(32)` over `a-z0-9A-Z-_`,
//! stored symmetric-encrypted; the HMAC-SHA1 key is the secret string's
//! UTF-8 bytes directly (NOT base32-decoded) unless the decrypted secret
//! carries the `base32:` import prefix. 6 digits, 30 s period,
//! verify window ±1. The otpauth secret param MUST be RFC 4648 base32
//! of the HMAC key bytes: authenticator apps base32-decode it, and a
//! raw BA secret (lowercase, `-`, `_`) renders as dashes with no code.

use hmac::{Hmac, KeyInit, Mac};
use sha1::Sha1;
use subtle::ConstantTimeEq;

type HmacSha1 = Hmac<Sha1>;

/// HOTP for one counter. `secret` is the raw BA secret string.
pub fn hotp(secret: &str, counter: u64, digits: u32) -> String {
    hotp_bytes(secret.as_bytes(), counter, digits)
}

/// HOTP with explicit key bytes (base32-imported secrets).
pub fn hotp_bytes(key: &[u8], counter: u64, digits: u32) -> String {
    let mut mac = match HmacSha1::new_from_slice(key) {
        Ok(mac) => mac,
        // HMAC accepts any key length; unreachable in practice.
        Err(_) => return "0".repeat(digits as usize),
    };
    mac.update(&counter.to_be_bytes());
    let digest = mac.finalize().into_bytes();
    let offset = (digest[digest.len() - 1] & 0x0f) as usize;
    let binary = (u32::from(digest[offset] & 0x7f) << 24)
        | (u32::from(digest[offset + 1]) << 16)
        | (u32::from(digest[offset + 2]) << 8)
        | u32::from(digest[offset + 3]);
    let modulus = 10u32.pow(digits);
    format!("{:0width$}", binary % modulus, width = digits as usize)
}

/// Verify a TOTP code at a Unix timestamp, window ±1 step, comparing
/// every candidate in constant time (BA does not early-exit).
pub fn verify_totp(secret: &str, code: &str, unix_seconds: u64) -> bool {
    let counter = unix_seconds / 30;
    let mut matched = false;
    for delta in [-1i64, 0, 1] {
        let candidate_counter = counter as i64 + delta;
        if candidate_counter < 0 {
            continue;
        }
        let generated = hotp(secret, candidate_counter as u64, 6);
        matched = (generated.len() == code.len()
            && bool::from(generated.as_bytes().ct_eq(code.as_bytes())))
            || matched;
    }
    matched
}

/// Verify with explicit key bytes (base32-imported secrets), ±1 window.
pub fn verify_totp_bytes(key: &[u8], code: &str, unix_seconds: u64) -> bool {
    let counter = unix_seconds / 30;
    let mut matched = false;
    for delta in [-1i64, 0, 1] {
        let candidate_counter = counter as i64 + delta;
        if candidate_counter < 0 {
            continue;
        }
        let generated = hotp_bytes(key, candidate_counter as u64, 6);
        matched = (generated.len() == code.len()
            && bool::from(generated.as_bytes().ct_eq(code.as_bytes())))
            || matched;
    }
    matched
}

/// Resolve a decrypted twoFactor secret to HMAC key bytes: a
/// `base32:` prefix (imported secrets) is base32-decoded after
/// uppercasing; generated secrets are used as UTF-8 directly.
pub fn totp_key_bytes(decrypted_secret: &str) -> Option<Vec<u8>> {
    match decrypted_secret.strip_prefix("base32:") {
        Some(encoded) => base32_decode(&encoded.to_uppercase()),
        None => Some(decrypted_secret.as_bytes().to_vec()),
    }
}

/// RFC 4648 base32 decode, padding optional (BA `@better-auth/utils`
/// base32). Returns None on any invalid character/length.
pub fn base32_decode(input: &str) -> Option<Vec<u8>> {
    let mut bits: u32 = 0;
    let mut bit_count: u32 = 0;
    let mut out = Vec::new();
    for ch in input.chars() {
        if ch == '=' {
            break;
        }
        let value = match ch {
            'A'..='Z' => ch as u32 - 'A' as u32,
            '2'..='7' => ch as u32 - '2' as u32 + 26,
            _ => return None,
        };
        bits = (bits << 5) | value;
        bit_count += 5;
        if bit_count >= 8 {
            bit_count -= 8;
            out.push((bits >> bit_count) as u8);
        }
    }
    Some(out)
}

/// RFC 4648 base32 encode, no padding (authenticator secret form).
pub fn base32_encode(input: &[u8]) -> String {
    const ALPHABET: &[u8; 32] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
    let mut out = String::with_capacity(input.len().div_ceil(5) * 8);
    for chunk in input.chunks(5) {
        let mut buf = [0u8; 5];
        buf[..chunk.len()].copy_from_slice(chunk);
        let n = u64::from_be_bytes([0, 0, 0, buf[0], buf[1], buf[2], buf[3], buf[4]]);
        let chars = match chunk.len() {
            1 => 2,
            2 => 4,
            3 => 5,
            4 => 7,
            _ => 8,
        };
        for i in 0..chars {
            out.push(ALPHABET[((n >> (35 - 5 * i)) & 31) as usize] as char);
        }
    }
    out
}

/// otpauth URL with the secret param as base32 of the exact HMAC key
/// bytes `totp_key_bytes` resolves, so an authenticator decoding it
/// derives the same key the server verifies with. Imported `base32:`
/// secrets pass their encoded form through (prefix stripped).
pub fn otpauth_url(issuer: &str, account: &str, raw_secret: &str) -> String {
    let secret = match raw_secret.strip_prefix("base32:") {
        Some(encoded) => encoded.trim_end_matches('=').to_uppercase(),
        None => base32_encode(raw_secret.as_bytes()),
    };
    format!(
        "otpauth://totp/{}:{}?secret={secret}&issuer={}&digits=6&period=30",
        encode_uri_component(issuer),
        encode_uri_component(account),
        encode_uri_component(issuer),
    )
}

fn encode_uri_component(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    for b in s.bytes() {
        match b {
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
            | b')' => out.push(b as char),
            _ => out.push_str(&format!("%{b:02X}")),
        }
    }
    out
}
