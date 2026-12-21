//! Golden parity runner stub (PLAN section 11).
//!
//! Full harness: same request corpus -> Node (reference) + Rust, diff
//! status/body/headers/side-effects (DB rows, queue jobs, WS events, audit),
//! normalizing only ids/timestamps/tokens. Corpus lives in `parity/corpus/`
//! (one JSON file per case, grows per module). This stub only defines the
//! case shape + CLI contract so Batch 1 can build on it.

use serde::Deserialize;

#[derive(Debug, Deserialize)]
#[allow(dead_code)]
struct ParityCase {
    /// Stable case id, e.g. "orders.create.happy-path".
    id: String,
    /// Module tick this case belongs to (PLAN section 3).
    module: String,
    method: String,
    path: String,
    #[serde(default)]
    headers: serde_json::Map<String, serde_json::Value>,
    #[serde(default)]
    body: Option<serde_json::Value>,
    /// Fields allowed to differ (ids/timestamps/tokens), JSON-pointer style.
    #[serde(default)]
    normalize: Vec<String>,
}

fn main() -> anyhow::Result<()> {
    let args: Vec<String> = std::env::args().collect();
    eprintln!(
        "ecomate-parity: scaffold stub. Usage (Batch 1): \
         ecomate-parity --node <base-url> --rust <base-url> --corpus <dir> [--module <name>]"
    );
    eprintln!("args received: {:?}", &args[1..]);
    // Exit non-zero so CI can never mistake the stub for a parity pass.
    std::process::exit(2);
}
