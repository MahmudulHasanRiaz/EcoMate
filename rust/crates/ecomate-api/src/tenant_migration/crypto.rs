//! `.ecomate` package crypto envelope (Node migration-package.ts
//! phase-1 format, MIGRATION-COVERAGE.md): header JSON line +
//! AES-256-GCM ciphertext. Key = scrypt(passphrase, salt,
//! N=16384, r=8, p=1, 32B); auth tag travels in the header
//! (ciphertext excludes it); Ed25519 signature over the domain
//! `signed_payload`, signer public key as SPKI DER base64.
//! SPEC §6 frame format (ECOMIG01/Argon2id) is NOT what Node
//! ships and is not implemented here.
//!
//! Verification order on unpack is fail-closed and mutation-free:
//! header/magic/manifest-digest/ciphertext-sha (domain
//! `parse_package`) -> kdf name -> Ed25519 verify -> scrypt ->
//! AES-GCM decrypt. No plaintext is returned on any failure.
//! Passphrases/keys are never logged or put in errors.

use aes_gcm::aead::Aead as _;
use aes_gcm::aes::Aes256;
use aes_gcm::aes::cipher::consts::{U12, U16};
use aes_gcm::{AesGcm, KeyInit as _, Nonce};
use base64::Engine as _;
use ecomate_domain::migration::{
    Manifest, PACKAGE_MAGIC, PACKAGE_VERSION, PackageHeader, check_passphrase, manifest_digest,
    parse_package, sha256_hex, signed_payload,
};
use ed25519_dalek::{Signature, SigningKey, VerifyingKey};

use super::dto::ApiError;
use ecomate_core::error::HttpError;

/// Node salt/IV sizes for packages this side creates. Unpack
/// accepts any salt length and 12- or 16-byte IVs (Node
/// `createCipheriv('aes-256-gcm')` accepts both), so a Node
/// package with different sizes still decrypts.
const SALT_LEN: usize = 16;
const IV_LEN: usize = 12;
const TAG_LEN: usize = 16;
/// SPKI DER prefix for Ed25519 (RFC 8410): SEQUENCE { SEQUENCE
/// { OID 1.3.101.112 }, BIT STRING } header, 44-byte total DER.
const SPKI_PREFIX: [u8; 12] = [
    0x30, 0x2a, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x70, 0x03, 0x21, 0x00,
];

fn bad(msg: impl Into<String>) -> ApiError {
    ApiError::bad(msg)
}

fn b64(data: &[u8]) -> String {
    base64::engine::general_purpose::STANDARD.encode(data)
}

fn unb64(field: &str, data: &str) -> Result<Vec<u8>, ApiError> {
    base64::engine::general_purpose::STANDARD
        .decode(data)
        .map_err(|_| bad(format!("Invalid .ecomate package: {field} is not base64")))
}

pub(super) fn entropy<const N: usize>() -> Result<[u8; N], ApiError> {
    use std::io::Read as _;
    let mut out = [0u8; N];
    std::fs::File::open("/dev/urandom")
        .and_then(|mut f| f.read_exact(&mut out))
        .map_err(|_| ApiError(HttpError::plain(500, "entropy unavailable")))?;
    Ok(out)
}

/// scrypt KDF exactly as Node deriveKey (N=16384 r=8 p=1, 32B),
/// after the shared passphrase-length gate.
fn derive_key(passphrase: &str, salt: &[u8]) -> Result<[u8; 32], ApiError> {
    check_passphrase(passphrase).map_err(|e| bad(e.to_string()))?;
    // log_n = 14 => N = 16384.
    let params = scrypt::Params::new(14, 8, 1)
        .map_err(|_| ApiError(HttpError::plain(500, "scrypt parameters invalid")))?;
    let mut key = [0u8; 32];
    scrypt::scrypt(passphrase.as_bytes(), salt, &params, &mut key)
        .map_err(|_| ApiError(HttpError::plain(500, "scrypt key derivation failed")))?;
    Ok(key)
}

fn gcm_encrypt(
    key: &[u8; 32],
    iv: &[u8],
    plaintext: &[u8],
) -> Result<(Vec<u8>, [u8; TAG_LEN]), ApiError> {
    let sealed = match iv.len() {
        12 => AesGcm::<Aes256, U12>::new(key.into())
            .encrypt(
                &Nonce::<U12>::try_from(iv).map_err(|_| bad("Invalid .ecomate package: bad iv"))?,
                plaintext,
            )
            .map_err(|_| ApiError(HttpError::plain(500, "package encryption failed")))?,
        16 => AesGcm::<Aes256, U16>::new(key.into())
            .encrypt(
                &Nonce::<U16>::try_from(iv).map_err(|_| bad("Invalid .ecomate package: bad iv"))?,
                plaintext,
            )
            .map_err(|_| ApiError(HttpError::plain(500, "package encryption failed")))?,
        _ => return Err(bad("Invalid .ecomate package: bad iv")),
    };
    let (ciphertext, tag) = sealed.split_at(sealed.len() - TAG_LEN);
    let mut tag_out = [0u8; TAG_LEN];
    tag_out.copy_from_slice(tag);
    Ok((ciphertext.to_vec(), tag_out))
}

fn gcm_decrypt(
    key: &[u8; 32],
    iv: &[u8],
    ciphertext: &[u8],
    tag: &[u8],
) -> Result<Vec<u8>, ApiError> {
    if tag.len() != TAG_LEN {
        return Err(bad("Invalid .ecomate package: bad auth tag"));
    }
    let mut sealed = Vec::with_capacity(ciphertext.len() + TAG_LEN);
    sealed.extend_from_slice(ciphertext);
    sealed.extend_from_slice(tag);
    // Wrong passphrase and tampered ciphertext are deliberately
    // indistinguishable (GCM auth failure), as in Node.
    let fail = || {
        bad("Invalid .ecomate package: decryption failed (wrong passphrase or corrupted package)")
    };
    match iv.len() {
        12 => AesGcm::<Aes256, U12>::new(key.into())
            .decrypt(
                &Nonce::<U12>::try_from(iv).map_err(|_| bad("Invalid .ecomate package: bad iv"))?,
                sealed.as_slice(),
            )
            .map_err(|_| fail()),
        16 => AesGcm::<Aes256, U16>::new(key.into())
            .decrypt(
                &Nonce::<U16>::try_from(iv).map_err(|_| bad("Invalid .ecomate package: bad iv"))?,
                sealed.as_slice(),
            )
            .map_err(|_| fail()),
        _ => Err(bad("Invalid .ecomate package: bad iv")),
    }
}

fn spki_der(public_key: &[u8; 32]) -> Vec<u8> {
    let mut der = Vec::with_capacity(SPKI_PREFIX.len() + 32);
    der.extend_from_slice(&SPKI_PREFIX);
    der.extend_from_slice(public_key);
    der
}

fn parse_spki_der(der: &[u8]) -> Result<[u8; 32], ApiError> {
    if der.len() != SPKI_PREFIX.len() + 32 || der[..SPKI_PREFIX.len()] != SPKI_PREFIX {
        return Err(bad(
            "Invalid .ecomate package: signer public key is not Ed25519 SPKI DER",
        ));
    }
    let mut key = [0u8; 32];
    key.copy_from_slice(&der[SPKI_PREFIX.len()..]);
    Ok(key)
}

/// Seal `plaintext` (bundle bytes) under `passphrase` with a
/// fresh per-package Ed25519 signing key, as Node pack does.
/// `manifest.manifest_sha256` is (re)computed here so the header
/// digest can never disagree with the manifest body.
pub(super) fn pack_package(
    manifest: &Manifest,
    plaintext: &[u8],
    passphrase: &str,
) -> Result<Vec<u8>, ApiError> {
    pack_with_entropy(
        manifest,
        plaintext,
        passphrase,
        &entropy::<SALT_LEN>()?,
        &entropy::<IV_LEN>()?,
        &entropy::<32>()?,
    )
}

fn pack_with_entropy(
    manifest: &Manifest,
    plaintext: &[u8],
    passphrase: &str,
    salt: &[u8],
    iv: &[u8],
    signing_seed: &[u8; 32],
) -> Result<Vec<u8>, ApiError> {
    let mut manifest = manifest.clone();
    manifest.manifest_sha256 = manifest_digest(&manifest).map_err(|e| bad(e.to_string()))?;
    let mut key = derive_key(passphrase, salt)?;
    let encrypted = gcm_encrypt(&key, iv, plaintext);
    key.fill(0);
    let (ciphertext, tag) = encrypted?;
    let signing = SigningKey::from_bytes(signing_seed);
    let signer_public_key = b64(&spki_der(&signing.verifying_key().to_bytes()));
    let mut header = PackageHeader {
        magic: PACKAGE_MAGIC.to_string(),
        version: PACKAGE_VERSION,
        manifest,
        kdf: "scrypt".to_string(),
        salt: b64(salt),
        iv: b64(iv),
        auth_tag: b64(&tag),
        ciphertext_sha256: sha256_hex(&ciphertext),
        signer_public_key,
        signature: String::new(),
    };
    let payload = signed_payload(&header).map_err(|e| bad(e.to_string()))?;
    use ed25519_dalek::Signer as _;
    header.signature = b64(&signing.sign(&payload).to_bytes());
    let header_json =
        serde_json::to_string(&header).map_err(|_| ApiError(HttpError::internal()))?;
    let mut pkg = Vec::with_capacity(header_json.len() + 1 + ciphertext.len());
    pkg.extend_from_slice(header_json.as_bytes());
    pkg.push(b'\n');
    pkg.extend_from_slice(&ciphertext);
    Ok(pkg)
}

/// Verify + decrypt a package. Every check runs before any
/// plaintext exists; callers must still validate the decoded
/// bundle/manifest before mutating anything.
pub(super) fn unpack_package(
    pkg: &[u8],
    passphrase: &str,
) -> Result<(PackageHeader, Vec<u8>), ApiError> {
    let (header, ciphertext) = parse_package(pkg).map_err(|e| bad(e.to_string()))?;
    if header.kdf != "scrypt" {
        return Err(bad(format!(
            "Unsupported .ecomate package kdf: {}",
            header.kdf
        )));
    }
    // Signature before KDF/decrypt: a forged/tampered package is
    // rejected without spending scrypt work on it.
    let public_key = parse_spki_der(&unb64("signerPublicKey", &header.signer_public_key)?)?;
    let verifying = VerifyingKey::from_bytes(&public_key)
        .map_err(|_| bad("Invalid .ecomate package: bad signer public key"))?;
    let signature_bytes = unb64("signature", &header.signature)?;
    let signature = Signature::from_slice(&signature_bytes)
        .map_err(|_| bad("Invalid .ecomate package: bad signature"))?;
    let payload = signed_payload(&header).map_err(|e| bad(e.to_string()))?;
    verifying
        .verify_strict(&payload, &signature)
        .map_err(|_| bad("Invalid .ecomate package: signature verification failed"))?;
    let salt = unb64("salt", &header.salt)?;
    let iv = unb64("iv", &header.iv)?;
    let tag = unb64("authTag", &header.auth_tag)?;
    let mut key = derive_key(passphrase, &salt)?;
    let plaintext = gcm_decrypt(&key, &iv, ciphertext, &tag);
    key.fill(0);
    Ok((header, plaintext?))
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]
mod tests {
    use super::*;
    use ecomate_domain::migration::{ManifestSource, ManifestTable, Mode, SourceKind};

    fn manifest() -> Manifest {
        Manifest {
            protocol_version: 1,
            package_id: "pkg-1".to_string(),
            created_at: "2026-12-21T00:00:00.000Z".to_string(),
            source: ManifestSource {
                kind: SourceKind::Multi,
                store_ref: "tenant-1".to_string(),
                slug: None,
                name: None,
                schema_fingerprint: "fp-1".to_string(),
                app_version: None,
            },
            mode: Mode::Replace,
            watermark: "42".to_string(),
            tables: vec![ManifestTable {
                name: "Product".to_string(),
                rows: 1,
                bytes: 4,
                sha256: sha256_hex(b"1\tx\n"),
                contains_secrets: false,
            }],
            files: vec![],
            redirects: vec![],
            reconnect_checklist: vec![],
            manifest_sha256: String::new(),
            extra: Default::default(),
        }
    }

    const PASS: &str = "correct horse battery";

    #[test]
    fn pack_unpack_round_trip() {
        let pkg = pack_with_entropy(
            &manifest(),
            b"bundle-plaintext",
            PASS,
            b"0123456789abcdef",
            b"0123456789ab",
            &[7u8; 32],
        )
        .unwrap();
        let (header, plain) = unpack_package(&pkg, PASS).unwrap();
        assert_eq!(plain, b"bundle-plaintext");
        assert_eq!(header.kdf, "scrypt");
        assert_eq!(header.manifest.package_id, "pkg-1");
        assert_eq!(unb64("salt", &header.salt).unwrap().len(), 16);
        assert_eq!(unb64("iv", &header.iv).unwrap().len(), 12);
        assert_eq!(unb64("authTag", &header.auth_tag).unwrap().len(), 16);
        assert_eq!(
            unb64("signerPublicKey", &header.signer_public_key)
                .unwrap()
                .len(),
            44
        );
    }

    /// Golden package produced by Node crypto (scryptSync
    /// N=16384 r=8 p=1 32B, aes-256-gcm, Ed25519 SPKI DER +
    /// sign over canonical signed payload) — the Node phase-1
    /// format from MIGRATION-COVERAGE.md. Proves cross-runtime
    /// envelope compatibility, not just Rust self-consistency.
    #[test]
    fn node_golden_package_unpacks() {
        let pkg = unb64(
            "pkg",
            "eyJtYWdpYyI6IkVDT01BVEUtTUlHUkFUSU9OIiwidmVyc2lvbiI6MSwibWFuaWZlc3QiOnsicHJvdG9jb2xWZXJzaW9uIjoxLCJwYWNrYWdlSWQiOiJwa2ctZ29sZGVuIiwiY3JlYXRlZEF0IjoiMjAyNi0xMi0yMVQwMDowMDowMC4wMDBaIiwic291cmNlIjp7ImtpbmQiOiJtdWx0aSIsInN0b3JlUmVmIjoidGVuYW50LTEiLCJzY2hlbWFGaW5nZXJwcmludCI6ImZwLTEifSwibW9kZSI6InJlcGxhY2UiLCJ3YXRlcm1hcmsiOiI0MiIsInRhYmxlcyI6W3sibmFtZSI6IlByb2R1Y3QiLCJyb3dzIjoxLCJieXRlcyI6NCwic2hhMjU2IjoiZDNjZGIxYTFiMjI5ZmEyYjg1ZDIxMmNhZGI3NjNjYjQzYWQ4MGQ5NDE5N2VhYzRmY2JhZDFhYTAxNDcyOWM4OSIsImNvbnRhaW5zU2VjcmV0cyI6ZmFsc2V9XSwiZmlsZXMiOltdLCJyZWRpcmVjdHMiOltdLCJyZWNvbm5lY3RDaGVja2xpc3QiOltdLCJtYW5pZmVzdFNoYTI1NiI6IjkyNzVkZDZiOGQ5ZWJlMzc5NTA0ZWZmNzY4YWMwMzVmZTljZjE1NWIwMTQwYzU3M2Y1MmNlOTI3ZTY2NGRjYjYifSwia2RmIjoic2NyeXB0Iiwic2FsdCI6Ik1ERXlNelExTmpjNE9XRmlZMlJsWmc9PSIsIml2IjoiTURFeU16UTFOamM0T1dGaSIsImF1dGhUYWciOiJyZm1ka1RWUWFZYU01ZlZBR3dXT2RnPT0iLCJjaXBoZXJ0ZXh0U2hhMjU2IjoiZTgwNDIyM2JmYTRlNmEzNzcwOTU2MGRlZGNlYTNmZTdjODdhMDM1YjE5ZGM2OTgxNTFkNDA0ODA4NDMwYmFiOCIsInNpZ25lclB1YmxpY0tleSI6Ik1Db3dCUVlESzJWd0F5RUEySFFkTUVsaW1uWS9oTlY0c04xa1J5bTU5Y0VvQVpLeWdvWFhWVkRYdmpNPSIsInNpZ25hdHVyZSI6Ik14clh0cGVIRkUya0puVVZqMVZRME5uVFh0UHEyRFllV0xFamJndHV5MmhZUFJaaTQ2QjFZOWtXblFIK3dDNnFKU21NUGlXZ091enRRY3crTm5iMkN3PT0ifQpHS512S+oa51/gUeMAkCrf",
        )
        .unwrap();
        let (header, plain) = unpack_package(&pkg, PASS).unwrap();
        assert_eq!(header.manifest.package_id, "pkg-golden");
        assert_eq!(plain, b"bundle-plaintext");
        // Wrong passphrase: GCM auth failure, no plaintext.
        let err = unpack_package(&pkg, "wrong horse battery").unwrap_err();
        assert_eq!(err.0.status, 400);
        assert!(
            err.0
                .message
                .as_str()
                .unwrap()
                .contains("decryption failed")
        );
    }

    #[test]
    fn tamper_and_short_passphrase_rejected() {
        let pkg = pack_with_entropy(
            &manifest(),
            b"data",
            PASS,
            b"0123456789abcdef",
            b"0123456789ab",
            &[7u8; 32],
        )
        .unwrap();
        // Flip a ciphertext byte: ciphertext-sha gate fires first.
        let mut tampered = pkg.clone();
        let last = tampered.len() - 1;
        tampered[last] ^= 0xff;
        assert!(unpack_package(&tampered, PASS).is_err());
        // Short passphrase rejected on both sides with Node message.
        let err = pack_package(&manifest(), b"data", "short").unwrap_err();
        assert_eq!(
            err.0.message.as_str(),
            Some("Migration package passphrase must be at least 12 characters")
        );
        assert!(unpack_package(&pkg, "short").is_err());
        // Bad SPKI prefix fails closed.
        assert!(parse_spki_der(&[0u8; 44]).is_err());
        assert!(parse_spki_der(&spki_der(&[1u8; 32])).is_ok());
    }

    #[test]
    fn sixteen_byte_iv_package_unpacks() {
        // Node createCipheriv also accepts 16-byte GCM IVs.
        let pkg = pack_with_entropy(
            &manifest(),
            b"data",
            PASS,
            b"0123456789abcdef",
            b"0123456789abcdef",
            &[7u8; 32],
        )
        .unwrap();
        let (_, plain) = unpack_package(&pkg, PASS).unwrap();
        assert_eq!(plain, b"data");
    }
}
