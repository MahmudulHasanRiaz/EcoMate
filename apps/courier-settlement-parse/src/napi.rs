//! napi-rs binding — Node.js entry point for the streaming parser.
//! Same shape as `apps/analytics-compute/src/napi.rs`: coarse-grained
//! single call (whole file bytes + meta JSON in, ParsedInvoice JSON
//! out), CPU work as an `AsyncTask` on libuv's worker pool (never
//! blocking the event loop), errors as rejected Promises, panics
//! caught so they reject instead of unwinding across Node-API.
//! Only owned data (`Vec<u8>`, `String`) crosses the thread boundary.

use napi::bindgen_prelude::*;
use napi_derive::napi;
use std::panic::{catch_unwind, AssertUnwindSafe};

pub struct ParseInvoiceTask {
    bytes: Vec<u8>,
    meta_json: String,
}

impl Task for ParseInvoiceTask {
    type Output = String;
    type JsValue = String;

    fn compute(&mut self) -> Result<Self::Output> {
        match catch_unwind(AssertUnwindSafe(|| {
            crate::boundary::parse_invoice_json(&self.bytes, &self.meta_json)
        })) {
            Ok(Ok(json)) => Ok(json),
            Ok(Err(e)) => Err(Error::from_reason(e)),
            Err(_) => Err(Error::from_reason(
                "courier-settlement-parse: internal error while parsing invoice",
            )),
        }
    }

    fn resolve(&mut self, _env: Env, output: Self::Output) -> Result<Self::JsValue> {
        Ok(output)
    }
}

/// Parse one courier invoice file (CSV or XLSX) without blocking the
/// event loop. `bytes` is the uploaded file; `meta_json` is
/// `{filename, mimeType?, aliases?, tzOffsetMinutes}`. Resolves to
/// the `ParsedInvoice` JSON string; rejects on unsupported provider
/// or parse failure (the adapter then falls back to the Node parser,
/// which reproduces today's behaviour and error surface exactly).
#[napi]
pub fn parse_invoice_async(bytes: Buffer, meta_json: String) -> AsyncTask<ParseInvoiceTask> {
    AsyncTask::new(ParseInvoiceTask {
        bytes: bytes.to_vec(),
        meta_json,
    })
}

/// Synchronous variant for tests / small files. Production uses the
/// async entry point — a 100k-row file would block the loop here.
#[napi]
pub fn parse_invoice_sync(bytes: Buffer, meta_json: String) -> Result<String> {
    match catch_unwind(AssertUnwindSafe(|| {
        crate::boundary::parse_invoice_json(&bytes, &meta_json)
    })) {
        Ok(Ok(json)) => Ok(json),
        Ok(Err(e)) => Err(Error::from_reason(e)),
        Err(_) => Err(Error::from_reason(
            "courier-settlement-parse: internal error while parsing invoice",
        )),
    }
}
