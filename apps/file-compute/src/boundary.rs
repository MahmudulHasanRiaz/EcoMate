//! JSON boundary between the pure core and the napi binding — same
//! shape as media-compute: coarse JSON in/out, errors as strings the
//! TS adapter turns into a JS fallback.

use crate::csv_parse::parse_csv;
use crate::feed_xml::{render_feed_batch, FeedBatch};
use std::fmt::Write as _;

fn json_escape_into(out: &mut String, s: &str) {
    out.push('"');
    for c in s.chars() {
        match c {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            '\u{08}' => out.push_str("\\b"),
            '\u{0c}' => out.push_str("\\f"),
            c if (c as u32) < 0x20 => {
                let _ = write!(out, "\\u{:04x}", c as u32);
            }
            c => out.push(c),
        }
    }
    out.push('"');
}

/// Parse an import CSV. Returns JSON `{fields, delimiter, data,
/// errors}` mirroring PapaParse's `{meta.fields, meta.delimiter,
/// data, errors}` for the importers' exact options. Serialised
/// manually: building a serde_json Map per row measurably dominated
/// parse time at 50k rows (bench example).
pub fn parse_csv_json(bytes: &[u8]) -> Result<String, String> {
    let result = parse_csv(bytes)?;
    let mut out = String::with_capacity(bytes.len() + bytes.len() / 2);
    out.push_str("{\"fields\":[");
    for (i, f) in result.fields.iter().enumerate() {
        if i > 0 {
            out.push(',');
        }
        json_escape_into(&mut out, f);
    }
    out.push_str("],\"delimiter\":");
    json_escape_into(&mut out, &result.delimiter);
    out.push_str(",\"data\":[");
    for (r, row) in result.data.iter().enumerate() {
        if r > 0 {
            out.push(',');
        }
        out.push('{');
        let mut first = true;
        for (name, value) in result.fields.iter().zip(row.values.iter()) {
            if let Some(v) = value {
                if !first {
                    out.push(',');
                }
                first = false;
                json_escape_into(&mut out, name);
                out.push(':');
                json_escape_into(&mut out, v);
            }
        }
        if !row.extra.is_empty() {
            if !first {
                out.push(',');
            }
            out.push_str("\"__parsed_extra\":[");
            for (i, v) in row.extra.iter().enumerate() {
                if i > 0 {
                    out.push(',');
                }
                json_escape_into(&mut out, v);
            }
            out.push(']');
        }
        out.push('}');
    }
    out.push_str("],\"errors\":[");
    for (i, e) in result.errors.iter().enumerate() {
        if i > 0 {
            out.push(',');
        }
        out.push_str("{\"type\":");
        json_escape_into(&mut out, &e.kind);
        out.push_str(",\"code\":");
        json_escape_into(&mut out, &e.code);
        out.push_str(",\"message\":");
        json_escape_into(&mut out, &e.message);
        let _ = write!(out, ",\"row\":{}}}", e.row);
    }
    out.push_str("]}");
    Ok(out)
}

/// Render one feed chunk. Input JSON: `{descriptions, items}` (see
/// feed_xml::FeedBatch). Returns the concatenated `<item>` XML.
pub fn render_feed_batch_json(input_json: &str) -> Result<String, String> {
    let batch: FeedBatch =
        serde_json::from_str(input_json).map_err(|e| format!("feed batch decode: {e}"))?;
    Ok(render_feed_batch(&batch))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn csv_json_shape() {
        let out = parse_csv_json(b"ID,SKU\n1,A").unwrap();
        let v: serde_json::Value = serde_json::from_str(&out).unwrap();
        assert_eq!(v["fields"][0], "ID");
        assert_eq!(v["data"][0]["SKU"], "A");
        assert_eq!(v["delimiter"], ",");
    }

    #[test]
    fn csv_json_escapes() {
        let out = parse_csv_json("ID,Name\n1,\"a\"\"b\\c\nd\"".as_bytes()).unwrap();
        let v: serde_json::Value = serde_json::from_str(&out).unwrap();
        assert_eq!(v["data"][0]["Name"], "a\"b\\c\nd");
    }

    #[test]
    fn feed_json_roundtrip() {
        let input = r#"{"descriptions":["<p>D</p>"],"items":[{"id":"S1","titleRaw":"T","descIdx":0,"link":"https://x/p","imageLink":"","additionalImageLinks":[],"availability":"in stock","price":"10","salePrice":null,"googleProductCategory":null,"productType":null,"brand":"B","color":null,"size":null,"gender":null,"material":null,"pattern":null,"customLabels":[],"itemGroupId":null}]}"#;
        let xml = render_feed_batch_json(input).unwrap();
        assert!(xml.contains("<g:description>D</g:description>"));
        assert!(!xml.contains("sale_price"));
    }
}

/// ── Chunked CSV delivery ──────────────────────────────────────────
/// Returning 50k rows as one JSON string would put a ~400-900 ms
/// JSON.parse back on the event loop — negating the win over
/// PapaParse's 782 ms synchronous parse (measured). Instead the
/// parsed rows stay in Rust under a handle and the adapter pulls
/// 2k-row slices, yielding between slices: total CPU is similar,
/// but no single event-loop block exceeds a slice (~15-35 ms), so
/// other tenants' requests interleave. The adapter releases the
/// handle in a finally; a hard cap on live handles bounds memory
/// if a caller ever leaks one (adapter then falls back to JS).
use crate::csv_parse::CsvParseResult;
use std::collections::HashMap;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Mutex;

const MAX_LIVE_CSV_HANDLES: usize = 128;
static NEXT_HANDLE: AtomicU64 = AtomicU64::new(1);
static CSV_STORE: Mutex<Option<HashMap<u64, CsvParseResult>>> = Mutex::new(None);

fn with_store<T>(f: impl FnOnce(&mut HashMap<u64, CsvParseResult>) -> T) -> T {
    let mut guard = CSV_STORE.lock().unwrap_or_else(|e| e.into_inner());
    f(guard.get_or_insert_with(HashMap::new))
}

/// Parse and store; returns JSON `{handle, fields, delimiter,
/// errors, totalRows}` — everything except the rows themselves.
pub fn parse_csv_start_json(bytes: &[u8]) -> Result<String, String> {
    let result = parse_csv(bytes)?;
    let total = result.data.len();
    let handle = NEXT_HANDLE.fetch_add(1, Ordering::Relaxed);
    let mut out = String::new();
    let _ = write!(out, "{{\"handle\":{handle},\"fields\":[");
    for (i, f) in result.fields.iter().enumerate() {
        if i > 0 {
            out.push(',');
        }
        json_escape_into(&mut out, f);
    }
    out.push_str("],\"delimiter\":");
    json_escape_into(&mut out, &result.delimiter);
    out.push_str(",\"errors\":[");
    for (i, e) in result.errors.iter().enumerate() {
        if i > 0 {
            out.push(',');
        }
        out.push_str("{\"type\":");
        json_escape_into(&mut out, &e.kind);
        out.push_str(",\"code\":");
        json_escape_into(&mut out, &e.code);
        out.push_str(",\"message\":");
        json_escape_into(&mut out, &e.message);
        let _ = write!(out, ",\"row\":{}}}", e.row);
    }
    let _ = write!(out, "],\"totalRows\":{total}}}");
    with_store(|store| {
        if store.len() >= MAX_LIVE_CSV_HANDLES {
            return Err("file-compute: too many live CSV handles".to_string());
        }
        store.insert(handle, result);
        Ok(())
    })?;
    Ok(out)
}

/// One slice of rows as a JSON array of row objects.
pub fn parse_csv_chunk_json(handle: u64, offset: usize, limit: usize) -> Result<String, String> {
    with_store(|store| {
        let result = store
            .get(&handle)
            .ok_or_else(|| "file-compute: unknown CSV handle".to_string())?;
        let mut out = String::from("[");
        for (r, row) in result
            .data
            .iter()
            .skip(offset)
            .take(limit)
            .enumerate()
        {
            if r > 0 {
                out.push(',');
            }
            out.push('{');
            let mut first = true;
            for (name, value) in result.fields.iter().zip(row.values.iter()) {
                if let Some(v) = value {
                    if !first {
                        out.push(',');
                    }
                    first = false;
                    json_escape_into(&mut out, name);
                    out.push(':');
                    json_escape_into(&mut out, v);
                }
            }
            if !row.extra.is_empty() {
                if !first {
                    out.push(',');
                }
                out.push_str("\"__parsed_extra\":[");
                for (i, v) in row.extra.iter().enumerate() {
                    if i > 0 {
                        out.push(',');
                    }
                    json_escape_into(&mut out, v);
                }
                out.push(']');
            }
            out.push('}');
        }
        out.push(']');
        Ok(out)
    })
}

pub fn parse_csv_release(handle: u64) -> bool {
    with_store(|store| store.remove(&handle).is_some())
}

#[cfg(test)]
mod chunk_tests {
    use super::*;

    #[test]
    fn start_chunk_release() {
        let meta = parse_csv_start_json(b"ID,SKU\n1,A\n2,B\n3,C").unwrap();
        let v: serde_json::Value = serde_json::from_str(&meta).unwrap();
        assert_eq!(v["totalRows"], 3);
        let handle = v["handle"].as_u64().unwrap();
        let chunk = parse_csv_chunk_json(handle, 1, 1).unwrap();
        let rows: serde_json::Value = serde_json::from_str(&chunk).unwrap();
        assert_eq!(rows[0]["SKU"], "B");
        assert!(parse_csv_release(handle));
        assert!(parse_csv_chunk_json(handle, 0, 1).is_err());
    }
}
