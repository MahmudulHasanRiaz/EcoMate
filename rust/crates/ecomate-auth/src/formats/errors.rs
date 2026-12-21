//! Typed format errors. Never carries secret material.

use thiserror::Error;

/// A stored Better Auth value could not be parsed or verified.
#[derive(Debug, Error, PartialEq, Eq)]
pub enum FormatError {
    /// Stored password hash is not `saltHex:keyHex`.
    #[error("invalid password hash format")]
    InvalidPasswordHash,
    /// Scrypt derivation failed (parameter/memory bound).
    #[error("scrypt derivation failed")]
    Scrypt,
    /// Signed cookie value has no signature segment.
    #[error("signed cookie missing signature")]
    MissingSignature,
    /// Cookie signature did not verify.
    #[error("cookie signature mismatch")]
    SignatureMismatch,
    /// Base64/hex decoding failed.
    #[error("invalid encoding")]
    InvalidEncoding,
    /// Symmetric ciphertext too short or authentication failed.
    #[error("symmetric decryption failed")]
    Decrypt,
    /// Decrypted bytes are not UTF-8.
    #[error("decrypted value is not UTF-8")]
    NotUtf8,
    /// `$ba$<version>$` envelope with an unknown key version.
    #[error("unknown secret version {0}")]
    UnknownSecretVersion(u32),
}
