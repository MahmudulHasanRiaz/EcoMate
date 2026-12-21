//! Better Auth symmetric encryption (`crypto/index` 1.7.30):
//! XChaCha20-Poly1305, key = SHA-256(secret UTF-8), 24-byte random nonce
//! prepended (noble `managedNonce`), whole thing lowercase hex.
//! With key rotation (`BETTER_AUTH_SECRETS`) the stored form is
//! `$ba$<version>$<hex>`; with a single `BETTER_AUTH_SECRET` it is bare
//! hex. Used for email-OTP (when `storeOTP: "encrypted"`), twoFactor
//! secret and backup codes (when `storeBackupCodes: "encrypted"`).

use chacha20poly1305::{KeyInit, XChaCha20Poly1305, XNonce, aead::Aead};
use sha2::{Digest, Sha256};

use super::errors::FormatError;
use super::password::hex_decode;

const NONCE_LEN: usize = 24;
const ENVELOPE_PREFIX: &str = "$ba$";

fn key_for(secret: &str) -> [u8; 32] {
    Sha256::digest(secret.as_bytes()).into()
}

/// Decrypt a bare-hex BA symmetric payload with a single secret.
pub fn symmetric_decrypt(secret: &str, stored_hex: &str) -> Result<String, FormatError> {
    let raw = hex_decode(stored_hex)?;
    if raw.len() <= NONCE_LEN {
        return Err(FormatError::Decrypt);
    }
    let (nonce, ciphertext) = raw.split_at(NONCE_LEN);
    let cipher = XChaCha20Poly1305::new((&key_for(secret)).into());
    let plaintext = cipher
        .decrypt(
            &XNonce::try_from(nonce).map_err(|_| FormatError::Decrypt)?,
            ciphertext,
        )
        .map_err(|_| FormatError::Decrypt)?;
    String::from_utf8(plaintext).map_err(|_| FormatError::NotUtf8)
}

/// Parse the `$ba$<version>$<hex>` rotation envelope, if present.
/// Returns `(version, hex)`; bare hex returns `None`.
pub fn parse_envelope(stored: &str) -> Option<(u32, &str)> {
    let rest = stored.strip_prefix(ENVELOPE_PREFIX)?;
    let (version, hex) = rest.split_once('$')?;
    let version: u32 = version.parse().ok()?;
    Some((version, hex))
}

/// Decrypt with a versioned key set; bare hex falls back to
/// `legacy_secret` exactly as BA does.
pub fn symmetric_decrypt_versioned(
    keys: &[(u32, &str)],
    legacy_secret: Option<&str>,
    stored: &str,
) -> Result<String, FormatError> {
    if let Some((version, hex)) = parse_envelope(stored) {
        let secret = keys
            .iter()
            .find(|(v, _)| *v == version)
            .map(|(_, s)| *s)
            .ok_or(FormatError::UnknownSecretVersion(version))?;
        return symmetric_decrypt(secret, hex);
    }
    match legacy_secret {
        Some(secret) => symmetric_decrypt(secret, stored),
        None => Err(FormatError::Decrypt),
    }
}
