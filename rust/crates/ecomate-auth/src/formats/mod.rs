//! Better Auth 1.7.30 wire/storage formats, pinned from the real dist
//! (Batch 6 spike). Spec + golden vectors: `AUTH-FORMATS.md` at the
//! workspace root of this lane. Bidirectional compatibility with Node
//! is the auth cutover gate (AUTH-DESIGN §10–11).

mod cookie;
mod errors;
mod identifiers;
mod issuance;
mod jwt;
mod oauth;
mod password;
mod symmetric;
mod totp;

pub use cookie::{
    cookie_cache_signature, sign_cookie_value, trust_device_token, verify_cookie_cache_signature,
    verify_signed_cookie_value,
};
pub use errors::FormatError;
pub use identifiers::{
    email_otp_identifier, phone_otp_identifier, phone_reset_identifier, reset_password_identifier,
    split_otp_value, trust_device_identifier, two_factor_attempts_identifier,
};
pub use issuance::{
    generate_backup_codes, generate_id, generate_otp, generate_random_string, hash_scrypt_password,
    hash_scrypt_with_salt, password_length_ok, random_hex, symmetric_encrypt,
    symmetric_encrypt_with_nonce, verify_password,
};
pub use jwt::{
    EmailVerificationClaims, JwtError, create_email_verification_token,
    verify_email_verification_token,
};
pub use oauth::{
    generate_code_verifier, generate_handoff_code, generate_oauth_state, handoff_code_shape_ok,
    hash_handoff_code, oauth_state_identifier, pkce_s256_challenge,
};
pub use password::verify_scrypt_password;
pub use symmetric::{parse_envelope, symmetric_decrypt, symmetric_decrypt_versioned};
pub use totp::{
    base32_decode, base32_encode, hotp, hotp_bytes, otpauth_url, totp_key_bytes, verify_totp,
    verify_totp_bytes,
};

#[cfg(test)]
#[allow(clippy::panic, clippy::expect_used, clippy::unwrap_used)]
mod tests;
