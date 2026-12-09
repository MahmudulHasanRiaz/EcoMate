//! napi-rs binding — Node.js entry points for the media compute core.
//!
//! Same guidance as `apps/analytics-compute/src/napi.rs` (napi-rs v3):
//! * **Coarse-grained calls**: one call per batch (ingest set, signing
//!   set, manifest page) — never per-file/per-key calls.
//! * **CPU work off the event loop**: batch work runs as `AsyncTask`s
//!   on libuv's worker pool and resolves a `Promise`. Only owned data
//!   crosses into the task. For `Buffer` inputs that means an owned
//!   copy (`to_vec()`) taken synchronously on the JS thread: napi-rs v3
//!   is explicit that a `Buffer` wrapper shares the JS backing store
//!   and JS may mutate it while Rust reads, so borrowing it on a worker
//!   thread would be a data race. The copy is a memcpy; the hash it
//!   enables no longer blocks the event loop (the TS `sha256()` call
//!   does, synchronously, for up to 25 MB).
//! * **Errors as `napi::Result`** → rejected `Promise`; the adapter
//!   falls back to the JS implementation on any native failure.
//! * **No panics across the boundary**: `catch_unwind` in every task.
//! * **Thin wrapper**: logic lives in the pure modules + `boundary`.

use napi::bindgen_prelude::*;
use napi_derive::napi;
use std::panic::{catch_unwind, AssertUnwindSafe};

fn run_guarded<F>(what: &str, work: F) -> Result<String>
where
    F: FnOnce() -> std::result::Result<String, String>,
{
    match catch_unwind(AssertUnwindSafe(work)) {
        Ok(Ok(json)) => Ok(json),
        Ok(Err(e)) => Err(Error::from_reason(e)),
        Err(_) => Err(Error::from_reason(format!(
            "media-compute: internal error while {what}"
        ))),
    }
}

/// Generic JSON-in/JSON-out AsyncTask: the closure owns its inputs.
pub struct JsonTask {
    what: &'static str,
    work: Option<Box<dyn FnOnce() -> std::result::Result<String, String> + Send>>,
}

impl Task for JsonTask {
    type Output = String;
    type JsValue = String;

    fn compute(&mut self) -> Result<Self::Output> {
        let work = self
            .work
            .take()
            .ok_or_else(|| Error::from_reason("media-compute: task already run"))?;
        run_guarded(self.what, work)
    }

    fn resolve(&mut self, _env: Env, output: Self::Output) -> Result<Self::JsValue> {
        Ok(output)
    }
}

/// Fingerprint a batch of ingested files (magic-bytes + SHA-256 +
/// in-batch dedup grouping) off the event loop. Resolves to a JSON
/// array of `{magicValid, sha256, size, duplicateOf}` in input order.
#[napi]
pub fn fingerprint_batch_async(buffers: Vec<Buffer>, mimes: Vec<String>) -> AsyncTask<JsonTask> {
    // Owned copies while the JS thread still has control (see module
    // docs: the Buffer backing store is shared and mutable from JS).
    let owned: Vec<Vec<u8>> = buffers.iter().map(|b| b.to_vec()).collect();
    AsyncTask::new(JsonTask {
        what: "fingerprinting media batch",
        work: Some(Box::new(move || {
            crate::boundary::fingerprint_batch_json(&owned, &mimes)
        })),
    })
}

/// Sign a batch of local-media keys in one call. Resolves to a JSON
/// array of `{ok, url?, error?}` in input order. The secret is used
/// only as the HMAC key and never appears in the output.
#[napi]
pub fn sign_batch_async(
    keys: Vec<String>,
    expires_in_seconds: i64,
    secret: String,
    now_ms: i64,
) -> AsyncTask<JsonTask> {
    AsyncTask::new(JsonTask {
        what: "signing media URL batch",
        work: Some(Box::new(move || {
            crate::boundary::sign_batch_json(&keys, expires_in_seconds, &secret, now_ms)
        })),
    })
}

/// Classify a page of derivative manifests (`null` or JSON text each).
/// Resolves to a JSON array of `{hasUsableDerivative, missingAvif}`.
#[napi]
pub fn classify_manifests_async(manifests: Vec<Option<String>>) -> AsyncTask<JsonTask> {
    AsyncTask::new(JsonTask {
        what: "classifying derivative manifests",
        work: Some(Box::new(move || {
            crate::boundary::classify_manifests_json(&manifests)
        })),
    })
}

/// Synchronous single-signature verification. Exposed for parity tests
/// and ops checks; the hot delivery path stays on the TS verifier
/// (one HMAC is cheaper than the napi crossing).
#[napi]
pub fn verify_signature_sync(
    key: String,
    exp: String,
    sig: String,
    secret: String,
    now_ms: i64,
) -> bool {
    crate::signing::verify_local_media_signature(&key, &exp, &sig, &secret, now_ms)
}

/// Synchronous batch fingerprint for parity tests / small known-fast
/// inputs. Production ingest uses the async entry point.
#[napi]
pub fn fingerprint_batch_sync(buffers: Vec<Buffer>, mimes: Vec<String>) -> Result<String> {
    let owned: Vec<Vec<u8>> = buffers.iter().map(|b| b.to_vec()).collect();
    run_guarded("fingerprinting media batch", move || {
        crate::boundary::fingerprint_batch_json(&owned, &mimes)
    })
}
