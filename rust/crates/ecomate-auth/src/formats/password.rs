//! Better Auth 1.7.30 default password hash (`@better-auth/utils@0.5.2`
//! `password.node`): `saltHex:keyHex` where the salt is 16 random bytes
//! hex-encoded and that hex **string** (UTF-8 bytes) is the scrypt salt —
//! never the decoded bytes. N=16384, r=16, p=1, dkLen=64, password
//! NFKC-normalized first. Golden vectors: AUTH-FORMATS.md.

use subtle::ConstantTimeEq;
use unicode_normalization::UnicodeNormalization;

use super::errors::FormatError;

/// Verify a password against a stored BA scrypt hash.
///
/// Mirrors Node: split on the first `:`, derive, compare the hex strings
/// in constant time. A missing salt or key is an error (Node throws
/// `Invalid password hash`); a length mismatch is `Ok(false)`.
pub fn verify_scrypt_password(stored: &str, password: &str) -> Result<bool, FormatError> {
    let (salt, key_hex) = stored
        .split_once(':')
        .ok_or(FormatError::InvalidPasswordHash)?;
    if salt.is_empty() || key_hex.is_empty() {
        return Err(FormatError::InvalidPasswordHash);
    }
    let derived = derive_key(password, salt)?;
    let derived_hex = hex_encode(&derived);
    if derived_hex.len() != key_hex.len() {
        return Ok(false);
    }
    Ok(bool::from(derived_hex.as_bytes().ct_eq(key_hex.as_bytes())))
}

/// Derive the 64-byte scrypt key exactly as BA does.
pub(crate) fn derive_key(password: &str, salt_hex_string: &str) -> Result<[u8; 64], FormatError> {
    let normalized: String = password.nfkc().collect();
    // log_n = 14 => N = 16384; r = 16, p = 1, len = 64.
    let params = scrypt::Params::new(14, 16, 1).map_err(|_| FormatError::Scrypt)?;
    let mut out = [0u8; 64];
    scrypt::scrypt(
        normalized.as_bytes(),
        salt_hex_string.as_bytes(),
        &params,
        &mut out,
    )
    .map_err(|_| FormatError::Scrypt)?;
    Ok(out)
}

/// Lowercase hex, matching Node `Buffer.toString("hex")`.
pub(crate) fn hex_encode(bytes: &[u8]) -> String {
    const HEX: &[u8; 16] = b"0123456789abcdef";
    let mut out = String::with_capacity(bytes.len() * 2);
    for b in bytes {
        out.push(HEX[(b >> 4) as usize] as char);
        out.push(HEX[(b & 0x0f) as usize] as char);
    }
    out
}

/// Decode lowercase/uppercase hex; odd length or bad digit is an error.
pub(crate) fn hex_decode(s: &str) -> Result<Vec<u8>, FormatError> {
    if !s.len().is_multiple_of(2) {
        return Err(FormatError::InvalidEncoding);
    }
    let mut out = Vec::with_capacity(s.len() / 2);
    let bytes = s.as_bytes();
    for pair in bytes.as_chunks::<2>().0 {
        let hi = hex_val(pair[0])?;
        let lo = hex_val(pair[1])?;
        out.push((hi << 4) | lo);
    }
    Ok(out)
}

fn hex_val(b: u8) -> Result<u8, FormatError> {
    match b {
        b'0'..=b'9' => Ok(b - b'0'),
        b'a'..=b'f' => Ok(b - b'a' + 10),
        b'A'..=b'F' => Ok(b - b'A' + 10),
        _ => Err(FormatError::InvalidEncoding),
    }
}
