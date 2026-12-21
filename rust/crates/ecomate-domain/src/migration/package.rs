//! Package verification core: sha256, canonical JSON, manifest
//! digest, signed payload, HMAC chunk signing, `.ecomate` header
//! parse + pre-decrypt checks (Node migration-package.ts +
//! migration-protocol.ts hashing, main 69d487c). AES-256-GCM,
//! scrypt and Ed25519 primitives are IO-edge (coverage doc).

use hmac::{Hmac, KeyInit as _, Mac as _};
use serde_json::Value;
use sha2::{Digest as _, Sha256};
use std::collections::BTreeMap;
use subtle::ConstantTimeEq as _;

use super::errors::MigrationError;
use super::model::{Manifest, PACKAGE_MAGIC, PACKAGE_VERSION, PASSPHRASE_MIN_CHARS, PackageHeader};

type HmacSha256 = Hmac<Sha256>;

/// Decode exactly 32 bytes of hex; None on any malformation.
pub(crate) fn decode_hex_32(hex: &str) -> Option<[u8; 32]> {
    if hex.len() != 64 {
        return None;
    }
    let mut out = [0u8; 32];
    for (i, pair) in hex.as_bytes().as_chunks::<2>().0.iter().enumerate() {
        let hi = char::from(pair[0]).to_digit(16)?;
        let lo = char::from(pair[1]).to_digit(16)?;
        out[i] = u8::try_from(hi * 16 + lo).ok()?;
    }
    Some(out)
}

/// sha256 hex (Node sha256Hex / chunkSha256).
pub fn sha256_hex(data: &[u8]) -> String {
    let digest = Sha256::digest(data);
    let mut out = String::with_capacity(64);
    for byte in digest {
        out.push_str(&format!("{byte:02x}"));
    }
    out
}

/// Canonical JSON: sorted keys, no whitespace, undefined dropped
/// (Node canonicalJson). Key order is byte order; Node compares
/// UTF-16 code units — identical for ASCII keys, which every
/// protocol key is. Numbers render via serde_json (integers exact;
/// non-integer floats may differ from JS JSON.stringify — manifest
/// numeric fields are integers on main).
pub fn canonical_json(value: &Value) -> String {
    match value {
        Value::Null => "null".to_string(),
        Value::Bool(b) => b.to_string(),
        Value::Number(n) => n.to_string(),
        Value::String(s) => serde_json::to_string(s).unwrap_or_else(|_| "\"\"".to_string()),
        Value::Array(items) => {
            let inner: Vec<String> = items.iter().map(canonical_json).collect();
            format!("[{}]", inner.join(","))
        }
        Value::Object(map) => {
            let sorted: BTreeMap<&String, &Value> = map.iter().collect();
            let inner: Vec<String> = sorted
                .into_iter()
                .map(|(k, v)| {
                    format!(
                        "{}:{}",
                        serde_json::to_string(k).unwrap_or_else(|_| "\"\"".to_string()),
                        canonical_json(v)
                    )
                })
                .collect();
            format!("{{{}}}", inner.join(","))
        }
    }
}

/// Manifest digest: sha256 of canonical JSON without
/// manifestSha256 (Node manifestDigest).
pub fn manifest_digest(manifest: &Manifest) -> Result<String, MigrationError> {
    let mut value =
        serde_json::to_value(manifest).map_err(|_| MigrationError::PackageHeaderNotJson)?;
    if let Value::Object(map) = &mut value {
        map.remove("manifestSha256");
    }
    Ok(sha256_hex(canonical_json(&value).as_bytes()))
}

/// Verify manifest digest (constant-time on the hex bytes).
pub fn verify_manifest_digest(manifest: &Manifest) -> Result<(), MigrationError> {
    let computed = manifest_digest(manifest)?;
    if computed
        .as_bytes()
        .ct_eq(manifest.manifest_sha256.as_bytes())
        .into()
    {
        Ok(())
    } else {
        Err(MigrationError::ManifestDigestMismatch)
    }
}

/// Signed payload bytes for Ed25519 (Node signedPayload):
/// canonicalJson({manifest, ciphertextSha256, signerPublicKey}).
/// Signature verification itself is an IO-edge primitive.
pub fn signed_payload(header: &PackageHeader) -> Result<Vec<u8>, MigrationError> {
    let manifest =
        serde_json::to_value(&header.manifest).map_err(|_| MigrationError::PackageHeaderNotJson)?;
    let value = serde_json::json!({
        "manifest": manifest,
        "ciphertextSha256": header.ciphertext_sha256,
        "signerPublicKey": header.signer_public_key,
    });
    Ok(canonical_json(&value).into_bytes())
}

/// HMAC-SHA256 hex for server-to-server chunk calls after claim
/// (Node signChunkRequest).
pub fn sign_chunk_request(session_secret: &str, payload: &str) -> String {
    // HMAC accepts any key length; the Err arm is unreachable in
    // practice and falls back to an empty key rather than panic.
    let mut mac = match HmacSha256::new_from_slice(session_secret.as_bytes()) {
        Ok(mac) => mac,
        Err(_) => match HmacSha256::new_from_slice(&[]) {
            Ok(mac) => mac,
            Err(_) => return String::new(),
        },
    };
    mac.update(payload.as_bytes());
    let tag = mac.finalize().into_bytes();
    let mut out = String::with_capacity(64);
    for byte in tag {
        out.push_str(&format!("{byte:02x}"));
    }
    out
}

/// Constant-time HMAC verify (Node verifyChunkRequest; malformed
/// hex signature fails closed, Node Buffer.from would truncate).
pub fn verify_chunk_request(session_secret: &str, payload: &str, signature_hex: &str) -> bool {
    let expected = sign_chunk_request(session_secret, payload);
    let (Some(a), Some(b)) = (decode_hex_32(&expected), decode_hex_32(signature_hex)) else {
        return false;
    };
    a.ct_eq(&b).into()
}

/// Passphrase length gate (Node deriveKey, before scrypt).
pub fn check_passphrase(passphrase: &str) -> Result<(), MigrationError> {
    if passphrase.chars().count() < PASSPHRASE_MIN_CHARS {
        return Err(MigrationError::PassphraseTooShort);
    }
    Ok(())
}

/// Split a `.ecomate` package into header + ciphertext and run
/// every check Node unpackMigrationPackage runs before decrypt:
/// header JSON, magic/version, manifest digest, ciphertext
/// sha256. Ed25519 verify + AES-GCM decrypt are IO-edge steps
/// using `signed_payload` (see coverage doc).
pub fn parse_package(pkg: &[u8]) -> Result<(PackageHeader, &[u8]), MigrationError> {
    let nl = pkg
        .iter()
        .position(|b| *b == b'\n')
        .filter(|pos| *pos > 0)
        .ok_or(MigrationError::PackageMissingHeader)?;
    let header: PackageHeader =
        serde_json::from_slice(&pkg[..nl]).map_err(|_| MigrationError::PackageHeaderNotJson)?;
    if header.magic != PACKAGE_MAGIC || header.version != PACKAGE_VERSION {
        return Err(MigrationError::PackageUnsupported {
            magic: header.magic.clone(),
            version: u64::from(header.version),
        });
    }
    verify_manifest_digest(&header.manifest)?;
    let ciphertext = &pkg[nl + 1..];
    if sha256_hex(ciphertext) != header.ciphertext_sha256 {
        return Err(MigrationError::CiphertextChecksumMismatch);
    }
    Ok((header, ciphertext))
}
