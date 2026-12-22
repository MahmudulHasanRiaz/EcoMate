//! Better Auth 1.7.30 wire/storage formats, pinned from the real dist
//! (Batch 6 spike). Spec + golden vectors: `AUTH-FORMATS.md` at the
//! workspace root of this lane. Bidirectional compatibility with Node
//! is the auth cutover gate (AUTH-DESIGN §10–11).

mod cookie;
mod errors;
mod identifiers;
mod issuance;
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
    generate_id, generate_otp, generate_random_string, hash_scrypt_password, hash_scrypt_with_salt,
    password_length_ok, random_hex, symmetric_encrypt, symmetric_encrypt_with_nonce,
    verify_password,
};
pub use password::verify_scrypt_password;
pub use symmetric::{parse_envelope, symmetric_decrypt, symmetric_decrypt_versioned};
pub use totp::{hotp, hotp_bytes, verify_totp};

#[cfg(test)]
#[allow(clippy::panic, clippy::expect_used, clippy::unwrap_used)]
mod tests;
