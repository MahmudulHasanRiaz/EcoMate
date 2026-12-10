//! napi-rs binding — Node.js entry point for the compute core.
//!
//! Current napi-rs guidance applied here (napi.rs docs, 2026):
//! * **Coarse-grained calls**: one call carries the whole cohort as a
//!   single JSON string — never thousands of tiny per-order calls.
//! * **CPU work off the event loop**: `compute_pnl` is a blocking
//!   computation, so it runs as an `AsyncTask` on libuv's worker pool
//!   and resolves a `Promise`; it is NOT an `async fn` doing sync work
//!   on a Tokio worker, and it never blocks the JS thread. Only owned
//!   data (`String`) crosses into the task — no `Env`, no `JsValue`,
//!   no borrowed JS values cross the thread boundary.
//! * **Errors as `napi::Result`**: domain failures (`ComputeError`)
//!   become `Error::from_reason(...)` → a rejected `Promise` with a
//!   stable message; argument conversion failures throw synchronously
//!   before the `Promise` is created (napi-rs behaviour — documented
//!   in the adapter, which treats both as thrown errors, like the TS
//!   `computePnl` throw).
//! * **No panics across the boundary**: `compute` is wrapped in
//!   `catch_unwind` as a belt-and-braces; a panic becomes a rejected
//!   `Promise`, never a crash.
//! * **Thin wrapper**: all logic lives in the pure core (`boundary`);
//!   this module only moves a JSON string across.
//!
//! Build: `napi build --release` (platform-specific `.node` artifacts
//! are produced per-platform in CI — see `apps/analytics-compute/README.md`).
//! The `napi` Cargo feature gates this module so `cargo test` without it
//! exercises the pure core with no Node-API dependency.

use napi::bindgen_prelude::*;
use napi_derive::napi;
use std::panic::{catch_unwind, AssertUnwindSafe};

/// The blocking compute task: JSON in, JSON string out.
pub struct ComputePnlTask {
    input: String,
}

impl Task for ComputePnlTask {
    type Output = String;
    // Plain `String`: napi-rs converts it to a JS string on resolve.
    // (`JsString` is a handle type bound to the JS thread and must not be
    // produced from the worker pool; `resolve` runs on the JS thread, but
    // the `Output`/`JsValue` pair keeps the boundary to owned data.)
    type JsValue = String;

    fn compute(&mut self) -> Result<Self::Output> {
        // Belt-and-braces: a panic in the core must reject the Promise,
        // never unwind across the Node-API boundary.
        match catch_unwind(AssertUnwindSafe(|| {
            crate::boundary::compute_pnl_json(&self.input)
        })) {
            Ok(Ok(json)) => Ok(json),
            Ok(Err(e)) => Err(Error::from_reason(e.to_string())),
            Err(_) => Err(Error::from_reason(
                "analytics-compute: internal error while computing P&L",
            )),
        }
    }

    fn resolve(&mut self, _env: Env, output: Self::Output) -> Result<Self::JsValue> {
        Ok(output)
    }
}

/// Compute the P&L for a whole cohort without blocking the event loop.
/// JS name: `computePnlAsync` (napi-derive camelCases the export).
///
/// `input` is the `PnlInput` JSON string (money as strings, dates as
/// RFC 3339 — see `boundary` docs). Resolves to the `PnlResult` JSON
/// string; rejects with a JS `Error` on invalid input or a compute
/// error (e.g. an inverted marketing period).
#[napi]
pub fn compute_pnl_async(input: String) -> AsyncTask<ComputePnlTask> {
    AsyncTask::new(ComputePnlTask { input })
}

/// Synchronous variant for small cohorts / tests. JS name:
/// `computePnlSync`. Only for work known to
/// be fast — the async entry point above is the default for production
/// calls, because a large cohort would block the event loop here.
#[napi]
pub fn compute_pnl_sync(input: String) -> Result<String> {
    match catch_unwind(AssertUnwindSafe(|| {
        crate::boundary::compute_pnl_json(&input)
    })) {
        Ok(Ok(json)) => Ok(json),
        Ok(Err(e)) => Err(Error::from_reason(e.to_string())),
        Err(_) => Err(Error::from_reason(
            "analytics-compute: internal error while computing P&L",
        )),
    }
}

/// Generic JSON-in/JSON-out task for the additional coarse entry points
/// (fulfillment, marketing summary, P&L buckets). Same rules as
/// `ComputePnlTask`: owned `String` in, AsyncTask on the libuv pool,
/// panic → rejected Promise, never across the boundary.
// NOTE: `std::result::Result` spelled out — bare `Result` in this module
// is `napi::Result` (bindgen_prelude), whose error parameter must be
// `AsRef<str>`; the boundary fns return the domain `ComputeError`.
pub struct ComputeJsonTask {
    input: String,
    compute: fn(&str) -> std::result::Result<String, crate::error::ComputeError>,
    label: &'static str,
}

impl Task for ComputeJsonTask {
    type Output = String;
    type JsValue = String;

    fn compute(&mut self) -> Result<Self::Output> {
        let compute = self.compute;
        match catch_unwind(AssertUnwindSafe(|| compute(&self.input))) {
            Ok(Ok(json)) => Ok(json),
            Ok(Err(e)) => Err(Error::from_reason(e.to_string())),
            Err(_) => Err(Error::from_reason(format!(
                "analytics-compute: internal error while computing {}",
                self.label
            ))),
        }
    }

    fn resolve(&mut self, _env: Env, output: Self::Output) -> Result<Self::JsValue> {
        Ok(output)
    }
}

fn json_task(
    input: String,
    compute: fn(&str) -> std::result::Result<String, crate::error::ComputeError>,
    label: &'static str,
) -> AsyncTask<ComputeJsonTask> {
    AsyncTask::new(ComputeJsonTask {
        input,
        compute,
        label,
    })
}

/// Fulfillment cohort → `FulfillmentResult` JSON. JS: `computeFulfillmentAsync`.
#[napi]
pub fn compute_fulfillment_async(input: String) -> AsyncTask<ComputeJsonTask> {
    json_task(
        input,
        crate::boundary::compute_fulfillment_json,
        "fulfillment",
    )
}

/// Marketing summary cohort → grouped/segments/unrecognised JSON.
/// JS: `computeMarketingAsync`.
#[napi]
pub fn compute_marketing_async(input: String) -> AsyncTask<ComputeJsonTask> {
    json_task(input, crate::boundary::compute_marketing_json, "marketing")
}

/// One P&L cohort, many ranges → `PnlResult[]` JSON (overview trend).
/// JS: `computePnlBucketsAsync`.
#[napi]
pub fn compute_pnl_buckets_async(input: String) -> AsyncTask<ComputeJsonTask> {
    json_task(
        input,
        crate::boundary::compute_pnl_buckets_json,
        "P&L buckets",
    )
}

/// Product/variant P&L (slice D, dark behind ANALYTICS_PRODUCT_PNL_RUST).
/// JS name: `computeProductPnlAsync`. Same contract as computePnlAsync.
pub struct ComputeProductPnlTask {
    input: String,
}
impl Task for ComputeProductPnlTask {
    type Output = String;
    type JsValue = String;
    fn compute(&mut self) -> Result<Self::Output> {
        match catch_unwind(AssertUnwindSafe(|| {
            crate::product_pnl::compute_product_pnl_json(&self.input)
        })) {
            Ok(Ok(json)) => Ok(json),
            Ok(Err(e)) => Err(Error::from_reason(e.to_string())),
            Err(_) => Err(Error::from_reason(
                "analytics-compute: internal error while computing product P&L",
            )),
        }
    }
    fn resolve(&mut self, _env: Env, output: Self::Output) -> Result<Self::JsValue> {
        Ok(output)
    }
}
#[napi]
pub fn compute_product_pnl_async(input: String) -> AsyncTask<ComputeProductPnlTask> {
    AsyncTask::new(ComputeProductPnlTask { input })
}
