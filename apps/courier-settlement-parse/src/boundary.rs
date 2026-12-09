//! Node.js boundary: file bytes + a small JSON meta object in,
//! `ParsedInvoice` JSON string out. Money non-finites and dates use
//! the sentinel/ISO encodings documented in `types.rs`; the TS
//! adapter (`courier-parse-rs.adapter.ts`) revives them.

use crate::invoice::{parse_invoice_file, ParseAlias, ParseInput};
use serde::Deserialize;

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ParseMeta {
    pub filename: String,
    #[serde(default)]
    pub mime_type: Option<String>,
    #[serde(default)]
    pub aliases: Vec<ParseAlias>,
    /// `-new Date().getTimezoneOffset()` from the Node process.
    #[serde(default)]
    pub tz_offset_minutes: i32,
}

pub fn parse_invoice_json(bytes: &[u8], meta_json: &str) -> Result<String, String> {
    let meta: ParseMeta = serde_json::from_str(meta_json)
        .map_err(|e| format!("courier-parse: bad meta JSON: {e}"))?;
    let parsed = parse_invoice_file(&ParseInput {
        buffer: bytes,
        filename: &meta.filename,
        mime_type: meta.mime_type.as_deref(),
        aliases: &meta.aliases,
        tz_offset_minutes: meta.tz_offset_minutes,
    })
    .map_err(|e| e.to_string())?;
    serde_json::to_string(&parsed).map_err(|e| format!("courier-parse: serialize failed: {e}"))
}
