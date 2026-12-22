//! Issuance side of the pinned formats (wave 6): scrypt hashing,
//! symmetric encryption, id/token/OTP generation, bcrypt legacy verify.
//! Every output must be readable by Node better-auth 1.7.30 —
//! bidirectional compatibility is the cutover gate (AUTH-DESIGN §10).

use chacha20poly1305::{KeyInit, XChaCha20Poly1305, XNonce, aead::Aead};
use rand::RngCore;
use sha2::{Digest, Sha256};

use super::errors::FormatError;
use super::password::{derive_key, hex_encode};

/// `generateId` alphabet (AUTH-FORMATS §2).
const ID_ALPHABET: &[u8] = b"abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789";
/// `generateRandomString` base alphabet (AUTH-FORMATS §2).
const RANDOM_ALPHABET: &[u8] = b"abcdefghijklmnopqrstuvwxyz0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ-_";

fn random_from(alphabet: &[u8], len: usize) -> String {
    // Rejection sampling exactly like BA: no modulo bias.
    let n = alphabet.len() as u32;
    let limit = 256 - (256 % n);
    let mut out = String::with_capacity(len);
    let mut buf = [0u8; 64];
    let mut rng = rand::rng();
    while out.len() < len {
        rng.fill_bytes(&mut buf);
        for &b in &buf {
            if u32::from(b) < limit && out.len() < len {
                out.push(alphabet[(u32::from(b) % n) as usize] as char);
            }
        }
    }
    out
}

/// BA `generateId(size)` — session token is `generate_id(32)`,
/// reset token `generate_id(24)`, model ids `generate_id(32)`.
pub fn generate_id(size: usize) -> String {
    random_from(ID_ALPHABET, size)
}

/// BA `generateRandomString(n)` — TOTP secret, 2FA/trust identifiers.
pub fn generate_random_string(len: usize) -> String {
    random_from(RANDOM_ALPHABET, len)
}

/// Numeric OTP of `len` digits (email/phone plugins, length 6).
pub fn generate_otp(len: usize) -> String {
    random_from(b"0123456789", len)
}

/// Random bytes hex-encoded (salt / handoff tokens).
pub fn random_hex(bytes: usize) -> String {
    let mut buf = vec![0u8; bytes];
    rand::rng().fill_bytes(&mut buf);
    hex_encode(&buf)
}

/// Hash a new password in BA scrypt format `{saltHex}:{keyHex}`.
/// Salt is 16 random bytes hex-encoded; the hex string is the salt.
pub fn hash_scrypt_password(password: &str) -> Result<String, FormatError> {
    hash_scrypt_with_salt(password, &random_hex(16))
}

/// Deterministic variant for golden vectors.
pub fn hash_scrypt_with_salt(password: &str, salt_hex: &str) -> Result<String, FormatError> {
    let key = derive_key(password, salt_hex)?;
    Ok(format!("{salt_hex}:{}", hex_encode(&key)))
}

/// Verify dispatch identical to EcoMate Node: `$2*` = bcrypt legacy
/// (console operators), everything else BA scrypt.
pub fn verify_password(stored: &str, password: &str) -> Result<bool, FormatError> {
    if stored.starts_with("$2") {
        return bcrypt::verify(password, stored).map_err(|_| FormatError::InvalidPasswordHash);
    }
    super::password::verify_scrypt_password(stored, password)
}

/// Password length bounds: min 8, max 128 JS UTF-16 code units.
pub fn password_length_ok(password: &str) -> bool {
    let units = password.encode_utf16().count();
    (8..=128).contains(&units)
}

/// Symmetric-encrypt with a fresh 24-byte nonce, bare-hex stored form
/// (single-secret config; AUTH-FORMATS §5).
pub fn symmetric_encrypt(secret: &str, plaintext: &str) -> Result<String, FormatError> {
    let mut nonce = [0u8; 24];
    rand::rng().fill_bytes(&mut nonce);
    symmetric_encrypt_with_nonce(secret, plaintext, &nonce)
}

/// Deterministic variant for golden vectors.
pub fn symmetric_encrypt_with_nonce(
    secret: &str,
    plaintext: &str,
    nonce: &[u8; 24],
) -> Result<String, FormatError> {
    let key: [u8; 32] = Sha256::digest(secret.as_bytes()).into();
    let cipher = XChaCha20Poly1305::new((&key).into());
    let nonce_arr = XNonce::try_from(nonce.as_slice()).map_err(|_| FormatError::Decrypt)?;
    let ct = cipher
        .encrypt(&nonce_arr, plaintext.as_bytes())
        .map_err(|_| FormatError::Decrypt)?;
    let mut raw = nonce.to_vec();
    raw.extend_from_slice(&ct);
    Ok(hex_encode(&raw))
}

/// Backup codes: 10 codes × 10 chars over `a-z0-9A-Z`, displayed and
/// stored as `xxxxx-xxxxx` (two-factor plugin `generateBackupCodesFn`,
/// EcoMate amount/length config). Stored form is the JSON array
/// symmetric-encrypted (`storeBackupCodes: "encrypted"`).
pub fn generate_backup_codes() -> Vec<String> {
    (0..10)
        .map(|_| {
            let code = random_from(
                b"abcdefghijklmnopqrstuvwxyz0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ",
                10,
            );
            format!("{}-{}", &code[..5], &code[5..])
        })
        .collect()
}
