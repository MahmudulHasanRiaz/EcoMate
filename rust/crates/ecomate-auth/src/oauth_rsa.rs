//! RS256 (RSASSA-PKCS1-v1_5 + SHA-256) verification for Google
//! ID tokens against JWKS `n`/`e` (wave 17). Verify-only; no
//! private-key material ever enters this service.

use base64::Engine as _;
use base64::engine::general_purpose::URL_SAFE_NO_PAD as BASE64URL_NOPAD;
use rsa::pkcs1v15::Pkcs1v15Sign;
use rsa::{BoxedUint, PublicKey};
use sha2::{Digest, Sha256};

/// Verify `header.payload.signature` (all base64url) with the JWK
/// modulus/exponent (base64url big-endian). False on any defect.
pub fn verify_rs256(token: &str, n_b64url: &str, e_b64url: &str) -> bool {
    let mut parts = token.split('.');
    let (Some(header), Some(payload), Some(signature), None) =
        (parts.next(), parts.next(), parts.next(), parts.next())
    else {
        return false;
    };
    let (Ok(n_bytes), Ok(e_bytes), Ok(sig_bytes)) = (
        BASE64URL_NOPAD.decode(n_b64url),
        BASE64URL_NOPAD.decode(e_b64url),
        BASE64URL_NOPAD.decode(signature),
    ) else {
        return false;
    };
    let n = BoxedUint::from_be_slice_vartime(&n_bytes);
    let e = BoxedUint::from_be_slice_vartime(&e_bytes);
    // Reject toy moduli (Google keys are 2048-bit).
    if n.bit_width_vartime() < 2048 {
        return false;
    }
    let Ok(key) = PublicKey::new(n, e) else {
        return false;
    };
    let signing_input = format!("{header}.{payload}");
    let hashed = Sha256::digest(signing_input.as_bytes());
    key.verify(Pkcs1v15Sign::new::<Sha256>(), &hashed, &sig_bytes)
        .is_ok()
}
