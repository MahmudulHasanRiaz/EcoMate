//! TOTP (`@better-auth/utils@0.5.2` otp + two-factor plugin 1.7.30).
//! Generated secret: `generateRandomString(32)` over `a-z0-9A-Z-_`,
//! stored symmetric-encrypted; the HMAC-SHA1 key is the secret string's
//! UTF-8 bytes directly (NOT base32-decoded) unless the decrypted secret
//! carries the `base32:` import prefix. 6 digits, 30 s period,
//! verify window ±1, otpauth URL carries the raw secret string.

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
