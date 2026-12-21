//! Golden vectors computed independently in Python
//! (`batch6-auth-spike/proof/vectors.py`) and cross-verified against the
//! real pinned Node packages (`proof/verify.mjs`, 10/10 PASS).

use super::cookie::{
    cookie_cache_signature, sign_cookie_value, trust_device_token, verify_cookie_cache_signature,
    verify_signed_cookie_value,
};
use super::identifiers::split_otp_value;
use super::password::verify_scrypt_password;
use super::symmetric::{parse_envelope, symmetric_decrypt, symmetric_decrypt_versioned};
use super::totp::{hotp, verify_totp};

const SECRET: &str = "test-secret-for-golden-vectors-only";

#[test]
fn scrypt_golden() {
    let stored = "0123456789abcdeffedcba9876543210:bb68a5c89332e634a98a2ca6f60e2d68861b64f1fa59446dd8669396e5b76a66059da52a9ce48b43bddfc319aceddf788125882ae27c395f90306cb47e8264ae";
    assert_eq!(
        verify_scrypt_password(stored, "correct horse battery staple"),
        Ok(true)
    );
    assert_eq!(verify_scrypt_password(stored, "wrong"), Ok(false));
    assert!(verify_scrypt_password("no-colon", "x").is_err());
    assert!(verify_scrypt_password(":abc", "x").is_err());
}

#[test]
fn scrypt_nfkc_golden() {
    // Fullwidth password NFKC-normalizes to "password123".
    let stored = "0123456789abcdeffedcba9876543210:55b2cf5d24cd3239bca9a876b2ce3d9d24ba78de37a7eeaf47b3ac81150faacfe1523641cd82b96cb5a9ce1cb82abf355f029af2a90a0f0f5680e9eff5348707";
    assert_eq!(
        verify_scrypt_password(stored, "ｐａｓｓｗｏｒｄ１２３"),
        Ok(true)
    );
    assert_eq!(verify_scrypt_password(stored, "password123"), Ok(true));
}

#[test]
fn signed_cookie_golden() {
    let raw = "AbC123xYz09tokenValue32charsXX.JulY6BnNcKz+0ALsEgHPmS/xHIGSLegkC81EXyHMOr8=";
    assert_eq!(
        sign_cookie_value("AbC123xYz09tokenValue32charsXX", SECRET).as_deref(),
        Ok(raw)
    );
    assert_eq!(
        verify_signed_cookie_value(raw, SECRET).as_deref(),
        Ok("AbC123xYz09tokenValue32charsXX")
    );
    assert!(verify_signed_cookie_value(raw, "other-secret").is_err());
    assert!(verify_signed_cookie_value("no-signature", SECRET).is_err());
}

#[test]
fn cookie_cache_compact_golden() {
    let sign_input = "{\"session\":{\"id\":\"sess1\",\"token\":\"AbC123xYz09tokenValue32charsXX\",\"userId\":\"user1\"},\"user\":{\"id\":\"user1\",\"email\":\"a@b.c\"},\"updatedAt\":1797888000000,\"version\":\"1\",\"expiresAt\":1797888300000}";
    assert_eq!(
        cookie_cache_signature(sign_input, SECRET).as_deref(),
        Ok("P3ZAgKmzByPfM2YXGvrJ3KdRmffRwf_yYQKfmU3NNBM")
    );
    assert_eq!(
        verify_cookie_cache_signature(
            sign_input,
            "P3ZAgKmzByPfM2YXGvrJ3KdRmffRwf_yYQKfmU3NNBM",
            SECRET
        ),
        Ok(true)
    );
}

#[test]
fn trust_device_golden() {
    assert_eq!(
        trust_device_token("user1", "trust-device-AbC123xYz09tokenValue32ch", SECRET).as_deref(),
        Ok("G4xrPtdjEpjU2vk-mXwxObspApg7uIhlwFkfUSW9Vh8")
    );
}

#[test]
fn symmetric_golden() {
    // Fixed-nonce XChaCha20-Poly1305 vector from real noble ciphers.
    let stored = "000102030405060708090a0b0c0d0e0f1011121314151617b5e34574a988e958c83d53928bbc23894a48052a2860";
    assert_eq!(symmetric_decrypt(SECRET, stored).as_deref(), Ok("123456"));
    assert!(symmetric_decrypt("other-secret", stored).is_err());
    // Rotation envelope.
    let enveloped = format!("$ba$2${stored}");
    assert_eq!(parse_envelope(&enveloped), Some((2, stored)));
    assert_eq!(
        symmetric_decrypt_versioned(&[(2, SECRET)], None, &enveloped).as_deref(),
        Ok("123456")
    );
    assert!(symmetric_decrypt_versioned(&[(1, SECRET)], None, &enveloped).is_err());
    assert_eq!(
        symmetric_decrypt_versioned(&[], Some(SECRET), stored).as_deref(),
        Ok("123456")
    );
}

#[test]
fn totp_golden() {
    let secret = "aB3dEf7hIJKlMnOpQrStUvWxYz012345";
    assert_eq!(hotp(secret, 0, 6), "685227");
    assert_eq!(hotp(secret, 59_729_600, 6), "323055");
    // 1791888000 / 30 = 59729600 exactly.
    assert!(verify_totp(secret, "323055", 1_791_888_000));
    assert!(!verify_totp(secret, "000000", 1_791_888_000));
}

#[test]
fn otp_value_split() {
    assert_eq!(split_otp_value("123456:0"), ("123456", 0));
    assert_eq!(split_otp_value("abcdef:3"), ("abcdef", 3));
    assert_eq!(split_otp_value("123456"), ("123456", 0));
    assert_eq!(split_otp_value("123456:x"), ("123456", 0));
}
