//! Credential/secret cipher body (wave 16).
//!
//! Node parity is the contract: `EncryptionService`
//! (apps/backend/src/common/utils/encryption.ts, main 69d487c) is
//! AES-256-GCM, fresh random 16-byte IV, stored
//! `ivHex:tagHex:cipherHex`, key = 64 hex chars from
//! `APP_ENCRYPTION_KEY` else `LICENSE_ENCRYPTION_KEY`, fail-closed
//! with no fallback. Encrypting anything else would make rows
//! unreadable by Node during coexistence, so AES-GCM is the write
//! format. XChaCha20-Poly1305 is supported for decrypt (and an
//! explicit prefixed encrypt) so a future format migration has a
//! reader first; it is never written into Node-owned columns.
//!
//! Key material is never logged, never in Debug, never in errors.

use aes_gcm::aead::Aead;
use aes_gcm::aes::Aes256;
use aes_gcm::aes::cipher::consts::U16;
use aes_gcm::{AesGcm, KeyInit, Nonce};
use chacha20poly1305::{XChaCha20Poly1305, XNonce};
use rand::RngCore;

/// Node IV length (128-bit, nonstandard for GCM but load-bearing).
const IV_LEN: usize = 16;
const TAG_LEN: usize = 16;
const XNONCE_LEN: usize = 24;
/// Prefix marking XChaCha blobs; Node blobs have no prefix.
pub const XCHACHA_PREFIX: &str = "xchacha:";

type NodeCipher = AesGcm<Aes256, U16>;

/// Parsed 32-byte app encryption key. Debug is redacted.
#[derive(Clone)]
pub struct AppCipher {
    key: [u8; 32],
}

impl std::fmt::Debug for AppCipher {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("AppCipher(<redacted>)")
    }
}

pub fn hex_encode(bytes: &[u8]) -> String {
    let mut out = String::with_capacity(bytes.len() * 2);
    for b in bytes {
        out.push(char::from_digit(u32::from(b >> 4), 16).unwrap_or('0'));
        out.push(char::from_digit(u32::from(b & 0xf), 16).unwrap_or('0'));
    }
    out
}

pub fn hex_decode(s: &str) -> Result<Vec<u8>, String> {
    if !s.len().is_multiple_of(2) {
        return Err("Invalid ciphertext format".into());
    }
    let bytes = s.as_bytes();
    let mut out = Vec::with_capacity(s.len() / 2);
    let val = |c: u8| -> Result<u8, String> {
        match c {
            b'0'..=b'9' => Ok(c - b'0'),
            b'a'..=b'f' => Ok(c - b'a' + 10),
            b'A'..=b'F' => Ok(c - b'A' + 10),
            _ => Err("Invalid ciphertext format".into()),
        }
    };
    for pair in bytes.as_chunks::<2>().0 {
        out.push((val(pair[0])? << 4) | val(pair[1])?);
    }
    Ok(out)
}

impl AppCipher {
    /// Parse a 64-hex-char key exactly as Node `parseKey` does.
    /// Error messages match Node; the key itself never appears.
    pub fn from_hex(raw: &str) -> Result<Self, String> {
        let hex = raw.trim();
        if hex.is_empty() {
            return Err(
                "APP_ENCRYPTION_KEY is not set. Generate one with `openssl rand -hex 32`.".into(),
            );
        }
        if !hex.bytes().all(|b| b.is_ascii_hexdigit()) {
            return Err(
                "APP_ENCRYPTION_KEY must be hexadecimal. Generate one with `openssl rand -hex 32`."
                    .into(),
            );
        }
        if hex.len() != 64 {
            return Err(format!(
                "APP_ENCRYPTION_KEY must be 64 hex characters (32 bytes for AES-256), got {}. Generate one with `openssl rand -hex 32`.",
                hex.len()
            ));
        }
        let decoded = hex_decode(hex)?;
        let mut key = [0u8; 32];
        key.copy_from_slice(&decoded);
        Ok(Self { key })
    }

    /// From env chain `APP_ENCRYPTION_KEY` -> `LICENSE_ENCRYPTION_KEY`
    /// (Node order). `None` = unconfigured/invalid: callers keep the
    /// seam unwired (honest 501), never plaintext. The reason is
    /// returned for a boot log line without any key material.
    pub fn from_env() -> Result<Self, String> {
        let raw = std::env::var("APP_ENCRYPTION_KEY")
            .ok()
            .filter(|v| !v.trim().is_empty())
            .or_else(|| {
                std::env::var("LICENSE_ENCRYPTION_KEY")
                    .ok()
                    .filter(|v| !v.trim().is_empty())
            })
            .ok_or_else(|| "APP_ENCRYPTION_KEY is not set".to_string())?;
        Self::from_hex(&raw)
    }

    fn node_cipher(&self) -> NodeCipher {
        NodeCipher::new((&self.key).into())
    }

    /// Node-format encrypt: `ivHex:tagHex:cipherHex`.
    pub fn encrypt(&self, plaintext: &str) -> Result<String, String> {
        let mut iv = [0u8; IV_LEN];
        rand::rng().fill_bytes(&mut iv);
        self.encrypt_with_iv(plaintext, &iv)
    }

    fn encrypt_with_iv(&self, plaintext: &str, iv: &[u8; IV_LEN]) -> Result<String, String> {
        let nonce = Nonce::<U16>::try_from(iv.as_slice())
            .map_err(|_| "Invalid ciphertext format".to_string())?;
        let sealed = self
            .node_cipher()
            .encrypt(&nonce, plaintext.as_bytes())
            .map_err(|_| "encryption failed".to_string())?;
        let (cipher, tag) = sealed.split_at(sealed.len() - TAG_LEN);
        Ok(format!(
            "{}:{}:{}",
            hex_encode(iv),
            hex_encode(tag),
            hex_encode(cipher)
        ))
    }

    /// Decrypt Node AES-GCM blobs and `xchacha:`-prefixed blobs.
    /// Any tamper/format problem is one opaque error (Node throws;
    /// callers map to their contract), never partial plaintext.
    pub fn decrypt(&self, blob: &str) -> Result<String, String> {
        if let Some(rest) = blob.strip_prefix(XCHACHA_PREFIX) {
            return self.decrypt_xchacha(rest);
        }
        let parts: Vec<&str> = blob.split(':').collect();
        if parts.len() != 3 {
            return Err("Invalid ciphertext format".into());
        }
        let iv = hex_decode(parts[0])?;
        let tag = hex_decode(parts[1])?;
        let cipher = hex_decode(parts[2])?;
        if iv.len() != IV_LEN || tag.len() != TAG_LEN {
            return Err("Invalid ciphertext format".into());
        }
        let nonce = Nonce::<U16>::try_from(iv.as_slice())
            .map_err(|_| "Invalid ciphertext format".to_string())?;
        let mut sealed = cipher;
        sealed.extend_from_slice(&tag);
        let plain = self
            .node_cipher()
            .decrypt(&nonce, sealed.as_slice())
            .map_err(|_| "decryption failed".to_string())?;
        String::from_utf8(plain).map_err(|_| "decryption failed".to_string())
    }

    /// XChaCha20-Poly1305 encrypt, `xchacha:<nonceHex>:<cipherHex>`
    /// (tag appended to cipher by the AEAD). NOT for Node columns.
    pub fn encrypt_xchacha(&self, plaintext: &str) -> Result<String, String> {
        let mut nonce = [0u8; XNONCE_LEN];
        rand::rng().fill_bytes(&mut nonce);
        let cipher = XChaCha20Poly1305::new((&self.key).into());
        let sealed = cipher
            .encrypt(
                &XNonce::try_from(nonce.as_slice()).map_err(|_| "encryption failed".to_string())?,
                plaintext.as_bytes(),
            )
            .map_err(|_| "encryption failed".to_string())?;
        Ok(format!(
            "{XCHACHA_PREFIX}{}:{}",
            hex_encode(&nonce),
            hex_encode(&sealed)
        ))
    }

    fn decrypt_xchacha(&self, rest: &str) -> Result<String, String> {
        let (nonce_hex, cipher_hex) = rest
            .split_once(':')
            .ok_or_else(|| "Invalid ciphertext format".to_string())?;
        let nonce = hex_decode(nonce_hex)?;
        let sealed = hex_decode(cipher_hex)?;
        if nonce.len() != XNONCE_LEN {
            return Err("Invalid ciphertext format".into());
        }
        let cipher = XChaCha20Poly1305::new((&self.key).into());
        let plain = cipher
            .decrypt(
                &XNonce::try_from(nonce.as_slice())
                    .map_err(|_| "Invalid ciphertext format".to_string())?,
                sealed.as_slice(),
            )
            .map_err(|_| "decryption failed".to_string())?;
        String::from_utf8(plain).map_err(|_| "decryption failed".to_string())
    }
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]
mod tests {
    use super::*;

    fn cipher() -> AppCipher {
        AppCipher::from_hex(&"ab".repeat(32)).unwrap()
    }

    #[test]
    fn node_format_round_trip_and_shape() {
        let c = cipher();
        let blob = c.encrypt("{\"apiKey\":\"s3cret\"}").unwrap();
        let parts: Vec<&str> = blob.split(':').collect();
        assert_eq!(parts.len(), 3);
        assert_eq!(parts[0].len(), 32, "16-byte IV hex");
        assert_eq!(parts[1].len(), 32, "16-byte tag hex");
        assert_eq!(c.decrypt(&blob).unwrap(), "{\"apiKey\":\"s3cret\"}");
        // Fresh IV per encrypt.
        assert_ne!(blob, c.encrypt("{\"apiKey\":\"s3cret\"}").unwrap());
    }

    #[test]
    fn node_golden_vector_decrypts() {
        // AES-256-GCM, key 0xab*32, iv 0x01..0x10, plaintext
        // "hello ecomate" — produced by Node crypto.createCipheriv
        // ('aes-256-gcm', key, iv16) exactly as EncryptionService.
        let c = cipher();
        let iv: [u8; 16] = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16];
        let blob = c.encrypt_with_iv("hello ecomate", &iv).unwrap();
        // Golden from real Node crypto (verified 2026-12-22).
        assert_eq!(
            blob,
            "0102030405060708090a0b0c0d0e0f10:d8afba01e8c96281827ae642731272e8:dfc80fa4a072856b25a2aa35c1"
        );
        assert_eq!(c.decrypt(&blob).unwrap(), "hello ecomate");
        // Tamper one cipher hex digit -> opaque failure.
        let mut bad = blob.clone();
        bad.replace_range(bad.len() - 1.., if blob.ends_with('0') { "1" } else { "0" });
        assert!(c.decrypt(&bad).is_err());
        assert!(c.decrypt("not-a-blob").is_err());
        assert!(c.decrypt("zz:zz:zz").is_err());
    }

    #[test]
    fn key_parse_matches_node() {
        assert!(AppCipher::from_hex("").is_err());
        assert!(AppCipher::from_hex("xyz").is_err());
        assert!(AppCipher::from_hex(&"ab".repeat(16)).is_err());
        assert!(AppCipher::from_hex(&format!("  {}  ", "AB".repeat(32))).is_ok());
        // Debug never leaks.
        assert_eq!(format!("{:?}", cipher()), "AppCipher(<redacted>)");
    }

    #[test]
    fn xchacha_round_trip_prefixed() {
        let c = cipher();
        let blob = c.encrypt_xchacha("token-value").unwrap();
        assert!(blob.starts_with(XCHACHA_PREFIX));
        assert_eq!(c.decrypt(&blob).unwrap(), "token-value");
    }
}
