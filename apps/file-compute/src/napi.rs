//! napi-rs binding — same guidance as media-compute's napi.rs:
//! coarse-grained batch calls, AsyncTasks on the libuv pool, owned
//! copies of Buffer inputs, catch_unwind so no panic crosses into
//! Node, errors as rejected Promises (adapter falls back to JS).

use napi::bindgen_prelude::*;
use napi_derive::napi;
use std::panic::{catch_unwind, AssertUnwindSafe};

fn run_guarded<F>(what: &str, work: F) -> Result<String>
where
    F: FnOnce() -> std::result::Result<String, String>,
{
    match catch_unwind(AssertUnwindSafe(work)) {
        Ok(Ok(out)) => Ok(out),
        Ok(Err(e)) => Err(Error::from_reason(e)),
        Err(_) => Err(Error::from_reason(format!(
            "file-compute: internal error while {what}"
        ))),
    }
}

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
            .ok_or_else(|| Error::from_reason("file-compute: task already run"))?;
        run_guarded(self.what, work)
    }

    fn resolve(&mut self, _env: Env, output: Self::Output) -> Result<Self::JsValue> {
        Ok(output)
    }
}

/// Parse an import CSV off the event loop and store the rows under
/// a handle (chunked delivery — see boundary::parse_csv_start_json
/// for why one giant JSON return would negate the win). Resolves to
/// JSON `{handle, fields, delimiter, errors, totalRows}`.
#[napi]
pub fn parse_csv_start_async(buffer: Buffer) -> AsyncTask<JsonTask> {
    // Owned copy while the JS thread still has control (the Buffer
    // backing store is shared/mutable from JS).
    let owned: Vec<u8> = buffer.to_vec();
    AsyncTask::new(JsonTask {
        what: "parsing import CSV",
        work: Some(Box::new(move || {
            crate::boundary::parse_csv_start_json(&owned)
        })),
    })
}

/// Pull one slice of parsed rows (JSON array of row objects).
#[napi]
pub fn parse_csv_chunk_async(
    handle: i64,
    offset: i64,
    limit: i64,
) -> AsyncTask<JsonTask> {
    AsyncTask::new(JsonTask {
        what: "reading parsed CSV chunk",
        work: Some(Box::new(move || {
            crate::boundary::parse_csv_chunk_json(
                handle as u64,
                offset.max(0) as usize,
                limit.max(0) as usize,
            )
        })),
    })
}

/// Release a stored parse. Synchronous and cheap; the adapter calls
/// it in a finally so handles cannot leak on error paths.
#[napi]
pub fn parse_csv_release(handle: i64) -> bool {
    crate::boundary::parse_csv_release(handle as u64)
}

/// Render one product-feed chunk (≤250 products, variants expanded)
/// off the event loop. Input JSON `{descriptions, items}`; resolves
/// to the concatenated `<item>` XML for the chunk.
#[napi]
pub fn render_feed_batch_async(input_json: String) -> AsyncTask<JsonTask> {
    AsyncTask::new(JsonTask {
        what: "rendering feed chunk",
        work: Some(Box::new(move || {
            crate::boundary::render_feed_batch_json(&input_json)
        })),
    })
}

/// Synchronous variants for parity tests / ops checks. Production
/// paths use the async entry points.
#[napi]
pub fn parse_csv_sync(buffer: Buffer) -> Result<String> {
    let owned: Vec<u8> = buffer.to_vec();
    run_guarded("parsing import CSV", move || {
        crate::boundary::parse_csv_json(&owned)
    })
}

#[napi]
pub fn render_feed_batch_sync(input_json: String) -> Result<String> {
    run_guarded("rendering feed chunk", move || {
        crate::boundary::render_feed_batch_json(&input_json)
    })
}
