//! Node.js boundary shapes — JSON in / JSON out for the batch calls,
//! mirroring `apps/analytics-compute/src/boundary.rs`.
//!
//! Buffers cross as napi `Buffer`s (owned copies for the AsyncTask —
//! see `napi.rs`), everything else as JSON strings: one coarse call per
//! batch, never per-file/per-key calls. The signing secret crosses as a
//! plain string argument (it already lives in the Node process env);
//! it is never serialised into any output or error.

use serde::Serialize;

use crate::ingest;
use crate::manifest;
use crate::signing;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FingerprintEntry {
    pub magic_valid: bool,
    pub sha256: String,
    pub size: usize,
    /// Index of the first magic-valid entry with the same hash.
    pub duplicate_of: Option<usize>,
}

/// Fingerprint a batch of owned buffers. `mimes[i]` is the declared
/// MIME for `buffers[i]`; a length mismatch is a caller bug and errors
/// (the adapter falls back to JS, which then surfaces the real error).
pub fn fingerprint_batch_json(buffers: &[Vec<u8>], mimes: &[String]) -> Result<String, String> {
    if buffers.len() != mimes.len() {
        return Err(format!(
            "media-compute: fingerprint batch length mismatch ({} buffers, {} mimes)",
            buffers.len(),
            mimes.len()
        ));
    }
    let items: Vec<(&[u8], &str)> = buffers
        .iter()
        .zip(mimes.iter())
        .map(|(b, m)| (b.as_slice(), m.as_str()))
        .collect();
    let batch = ingest::fingerprint_batch(&items);
    let entries: Vec<FingerprintEntry> = batch
        .entries
        .into_iter()
        .zip(batch.duplicate_of)
        .map(|(entry, duplicate_of)| FingerprintEntry {
            magic_valid: entry.magic_valid,
            sha256: entry.sha256,
            size: entry.size,
            duplicate_of,
        })
        .collect();
    serde_json::to_string(&entries).map_err(|e| e.to_string())
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SignEntry {
    pub ok: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub url: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

/// Sign a batch of local-media keys. Per-key results, input order;
/// one bad key never fails the batch (push-media drop semantics).
pub fn sign_batch_json(
    keys: &[String],
    expires_in_seconds: i64,
    secret: &str,
    now_ms: i64,
) -> Result<String, String> {
    let key_refs: Vec<&str> = keys.iter().map(|k| k.as_str()).collect();
    let results = signing::sign_local_media_urls(&key_refs, expires_in_seconds, secret, now_ms);
    let entries: Vec<SignEntry> = results
        .into_iter()
        .map(|result| match result {
            Ok(url) => SignEntry {
                ok: true,
                url: Some(url),
                error: None,
            },
            Err(err) => SignEntry {
                ok: false,
                url: None,
                error: Some(err.to_string()),
            },
        })
        .collect();
    serde_json::to_string(&entries).map_err(|e| e.to_string())
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ManifestEntry {
    pub has_usable_derivative: bool,
    pub missing_avif: bool,
}

/// Classify a page of derivative manifests (JSON text or null each).
pub fn classify_manifests_json(manifests: &[Option<String>]) -> Result<String, String> {
    let refs: Vec<Option<&str>> = manifests.iter().map(|m| m.as_deref()).collect();
    let entries: Vec<ManifestEntry> = manifest::classify_manifests_json(&refs)
        .into_iter()
        .map(|class| ManifestEntry {
            has_usable_derivative: class.has_usable_derivative,
            missing_avif: class.missing_avif,
        })
        .collect();
    serde_json::to_string(&entries).map_err(|e| e.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn fingerprint_batch_json_shape() {
        let png = vec![0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
        let json = fingerprint_batch_json(
            &[png.clone(), png],
            &["image/png".into(), "image/png".into()],
        )
        .unwrap();
        let value: serde_json::Value = serde_json::from_str(&json).unwrap();
        assert_eq!(value[0]["magicValid"], true);
        assert_eq!(value[0]["duplicateOf"], serde_json::Value::Null);
        assert_eq!(value[1]["duplicateOf"], 0);
        assert!(fingerprint_batch_json(&[vec![]], &[]).is_err());
    }

    #[test]
    fn sign_batch_json_shape() {
        let json = sign_batch_json(
            &["a/b.jpg".into(), "../bad.jpg".into()],
            900,
            "test-secret",
            1_893_455_100_000,
        )
        .unwrap();
        let value: serde_json::Value = serde_json::from_str(&json).unwrap();
        assert_eq!(value[0]["ok"], true);
        assert!(value[0]["url"].as_str().unwrap().contains("exp=1893456000"));
        assert_eq!(value[1]["ok"], false);
        assert!(value[1]["error"]
            .as_str()
            .unwrap()
            .contains("Unsafe storage key"));
        // The secret never appears in output.
        assert!(!json.contains("test-secret"));
    }

    #[test]
    fn classify_manifests_json_shape() {
        let json = classify_manifests_json(&[Some(r#"{"small":"u"}"#.into()), None]).unwrap();
        let value: serde_json::Value = serde_json::from_str(&json).unwrap();
        assert_eq!(value[0]["hasUsableDerivative"], true);
        assert_eq!(value[0]["missingAvif"], true);
        assert_eq!(value[1]["hasUsableDerivative"], false);
    }
}
