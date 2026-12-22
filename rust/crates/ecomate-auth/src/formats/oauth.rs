//! OAuth state / PKCE formats pinned from better-auth 1.7.30 dist
//! (`oauth2/state`, `state`, `@better-auth/core/utils/state`) plus
//! EcoMate handoff-code hashing (`social-handoff.ts`,
//! `impersonation-handoff.ts`). Provider token exchange itself is NOT
//! implemented yet — see AUTH-COVERAGE.md wave 7 gaps.
//!
//! Pinned facts:
//! - Default `storeStateStrategy` is `"database"` (stateful): state =
//!   `generateRandomString(32)`, signed `better-auth.state` cookie
//!   (maxAge 300 s) carrying the state, verification row identifier
//!   `auth-state:{state}`, value = JSON stateData, expiresAt +600 s.
//! - stateData: `{callbackURL, codeVerifier, errorURL?, newUserURL?,
//!   link?, serverContext?, expiresAt (ms epoch, +600_000),
//!   requestSignUp?, idTokenNonce?, oauthState}`.
//! - `codeVerifier = generateRandomString(128)`; PKCE challenge is
//!   S256 = `base64url_nopad(SHA-256(verifier))` (RFC 7636).
//! - Callback errors redirect with `?error=<code>` where state errors
//!   map: security mismatch → `state_mismatch`, others verbatim
//!   (`state_not_found`, `state_invalid`, `state_generation_error`).
//! - Social/impersonation handoff codes: 32 random bytes hex (64
//!   chars), stored as SHA-256 hex of the code string.

use base64::Engine as _;
use base64::engine::general_purpose::URL_SAFE_NO_PAD as BASE64URL_NOPAD;
use sha2::{Digest, Sha256};

use super::issuance::{generate_random_string, random_hex};

/// Verification identifier for a database-stored OAuth state.
pub fn oauth_state_identifier(state: &str) -> String {
    format!("auth-state:{state}")
}

/// New OAuth `state` value (`generateRandomString(32)`).
pub fn generate_oauth_state() -> String {
    generate_random_string(32)
}

/// New PKCE code verifier (`generateRandomString(128)`).
pub fn generate_code_verifier() -> String {
    generate_random_string(128)
}

/// PKCE S256 code challenge for a verifier.
pub fn pkce_s256_challenge(verifier: &str) -> String {
    BASE64URL_NOPAD.encode(Sha256::digest(verifier.as_bytes()))
}

/// Social/impersonation handoff code: 32 random bytes, hex.
pub fn generate_handoff_code() -> String {
    random_hex(32)
}

/// Handoff code at rest: SHA-256 hex of the code string.
pub fn hash_handoff_code(code: &str) -> String {
    super::password::hex_encode(&Sha256::digest(code.as_bytes()))
}

/// Handoff code shape gate (`/^[0-9a-f]{64}$/` in social-handoff.ts).
pub fn handoff_code_shape_ok(code: &str) -> bool {
    code.len() == 64
        && code
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}
