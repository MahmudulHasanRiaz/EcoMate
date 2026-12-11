//! PapaParse-parity CSV parsing for the product/order importers.
//!
//! The TS call sites are identical in both importers:
//! `Papa.parse(content, { header: true, skipEmptyLines: true,
//! transformHeader: h => h.trim() })`, then errors split into critical
//! (everything except TooFewFields/TooManyFields) vs warnings.
//!
//! Why Rust: the controller buffers the whole upload (50 MB multipart
//! cap), copies it to a UTF-8 string, and PapaParse then runs
//! synchronously on the event loop. Measured 2026-12-10 (this VM):
//! 14.7 MB / 50k Woo rows = 782 ms of pure event-loop block and ~80 MB
//! heap — every other tenant sharing the process stalls for that long,
//! and a 50 MB file extrapolates to ~2.7 s. The DB writes that follow
//! dominate import wall time, but they yield; the parse does not.
//! This parser runs as a napi AsyncTask on the libuv pool.
//!
//! Parity (probed against papaparse 5.7.1, encoded in tests):
//! * BOM stripped; CRLF / CR / LF row endings; quoted fields with
//!   embedded delimiters, newlines and `""` escapes.
//! * Delimiter auto-detect among `, ; \t |` (Papa's default when
//!   `delimiter` is unset — a semicolon Woo export parses today and
//!   must keep parsing). Undetectable (single column) defaults to `,`
//!   and reports Papa's UndetectableDelimiter error — which the
//!   importers treat as CRITICAL, so a header-only single-column file
//!   is rejected today; preserved exactly.
//! * Headers trimmed; duplicate headers renamed `ID`, `ID_1`, …
//!   (Papa behaviour, verified by probe).
//! * skipEmptyLines: truly empty lines dropped; a `,,` line is a data
//!   row of empty fields (verified by probe).
//! * TooFewFields: missing keys are ABSENT (JS `undefined`), not "".
//! * TooManyFields: surplus values land in `__parsed_extra`.
//! * Unterminated quote: `MissingQuotes` critical error, field value
//!   is the text up to EOF (Papa behaviour, verified by probe).
//! * Values are never trimmed or type-coerced (Papa `dynamicTyping`
//!   is off at both call sites).

use serde::Serialize;
use std::collections::HashMap;

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct CsvError {
    #[serde(rename = "type")]
    pub kind: String,
    pub code: String,
    pub message: String,
    /// Papa's `row`: 0-based index into the data rows for field
    /// mismatches; for MissingQuotes Papa reports the row index
    /// counting the header (probed: first data row = 1). Preserved.
    pub row: usize,
}

#[derive(Debug, Clone, PartialEq)]
pub struct CsvParseResult {
    pub fields: Vec<String>,
    pub delimiter: String,
    /// One row per data record, aligned to `fields`; `None` = Papa
    /// `undefined` (TooFewFields). Surplus values in `extra`.
    pub data: Vec<CsvRow>,
    pub errors: Vec<CsvError>,
}

#[derive(Debug, Clone, PartialEq)]
pub struct CsvRow {
    pub values: Vec<Option<String>>,
    pub extra: Vec<String>,
}

const DELIMITERS: [u8; 4] = *b",;\t|";

/// Count delimiter candidates on the first non-empty line, outside
/// quotes. Papa samples up to 10 rows and picks the most consistent;
/// the header line decides every realistic Woo/order export. Ties and
/// single-column files resolve to `,` (with Papa's error when no
/// candidate appears at all in the sampled text).
fn detect_delimiter(text: &str) -> (u8, bool) {
    let mut counts = [0usize; 4];
    let mut in_quotes = false;
    let mut chars = text.chars().peekable();
    let mut saw_any = false;
    while let Some(c) = chars.next() {
        match c {
            '"' => {
                if in_quotes && chars.peek() == Some(&'"') {
                    chars.next();
                } else {
                    in_quotes = !in_quotes;
                }
            }
            '\n' | '\r' if !in_quotes => {
                if saw_any {
                    break;
                }
            }
            _ if !in_quotes => {
                saw_any = true;
                for (i, d) in DELIMITERS.iter().enumerate() {
                    if c as u32 == *d as u32 {
                        counts[i] += 1;
                    }
                }
            }
            _ => {}
        }
    }
    let best = counts.iter().enumerate().max_by_key(|(_, c)| **c);
    match best {
        Some((i, &n)) if n > 0 => (DELIMITERS[i], true),
        _ => (b',', false),
    }
}

struct RawRow {
    fields: Vec<String>,
    /// Set when a quoted field ran to EOF unterminated.
    missing_quotes: bool,
}

/// Tokenize into rows of fields. Unquoted fields are sliced straight
/// out of the input (one allocation per field, no per-char copying);
/// only quoted fields build a String incrementally.
/// PapaParse auto-detects ONE linebreak sequence from the first
/// break in the file (`meta.linebreak`): a CRLF file's lone LF is
/// field data, an LF file keeps the CR of a later CRLF in the last
/// field, etc. Probed against papaparse 5.7.1; preserved exactly so
/// flipping the flag never changes how a mixed-ending export parses.
#[derive(Clone, Copy, PartialEq)]
enum Linebreak {
    CrLf,
    Lf,
    Cr,
}

fn detect_linebreak(text: &str) -> Linebreak {
    let bytes = text.as_bytes();
    let mut in_quotes = false;
    let mut i = 0;
    while i < bytes.len() {
        match bytes[i] {
            b'"' => {
                if in_quotes && bytes.get(i + 1) == Some(&b'"') {
                    i += 1;
                } else {
                    in_quotes = !in_quotes;
                }
            }
            b'\r' if !in_quotes => {
                return if bytes.get(i + 1) == Some(&b'\n') {
                    Linebreak::CrLf
                } else {
                    Linebreak::Cr
                };
            }
            b'\n' if !in_quotes => return Linebreak::Lf,
            _ => {}
        }
        i += 1;
    }
    Linebreak::Lf
}

fn tokenize(text: &str, delim: u8) -> Vec<RawRow> {
    let linebreak = detect_linebreak(text);
    let bytes = text.as_bytes();
    let mut rows = Vec::new();
    let mut fields: Vec<String> = Vec::new();
    let mut i = 0usize;
    // Current field: either a slice [start, i) of `text`, or `owned`
    // once quotes/escapes force materialisation.
    let mut start = 0usize;
    let mut owned: Option<String> = None;
    let mut in_quotes = false;
    let mut field_quoted = false;
    let mut line_started = false;

    macro_rules! take_field {
        ($end:expr) => {{
            match owned.take() {
                Some(s) => s,
                None => text[start..$end].to_string(),
            }
        }};
    }

    while i < bytes.len() {
        let b = bytes[i];
        if in_quotes {
            if b == b'"' {
                let seg = &text[start..i];
                owned.get_or_insert_with(String::new).push_str(seg);
                if bytes.get(i + 1) == Some(&b'"') {
                    owned.as_mut().unwrap().push('"');
                    i += 2;
                } else {
                    in_quotes = false;
                    i += 1;
                }
                start = i;
            } else {
                i += 1; // byte scan is safe: '"' never occurs inside a UTF-8 multibyte char
            }
            continue;
        }
        match b {
            b'"' if i == start && !field_quoted && owned.is_none() => {
                in_quotes = true;
                field_quoted = true;
                line_started = true;
                i += 1;
                start = i;
            }
            _ if b == delim => {
                // After a closing quote, trailing chars up to the
                // delimiter belong to the field (Papa keeps them).
                if let Some(s) = owned.as_mut() {
                    if start < i {
                        let seg = &text[start..i];
                        s.push_str(seg);
                    }
                }
                fields.push(take_field!(i));
                field_quoted = false;
                line_started = true;
                i += 1;
                start = i;
            }
            b'\r' | b'\n'
                if (linebreak == Linebreak::CrLf
                    && b == b'\r'
                    && bytes.get(i + 1) == Some(&b'\n'))
                    || (linebreak == Linebreak::Lf && b == b'\n')
                    || (linebreak == Linebreak::Cr && b == b'\r') =>
            {
                if let Some(s) = owned.as_mut() {
                    if start < i {
                        let seg = &text[start..i];
                        s.push_str(seg);
                    }
                }
                fields.push(take_field!(i));
                field_quoted = false;
                if linebreak == Linebreak::CrLf {
                    i += 1;
                }
                i += 1;
                start = i;
                rows.push(RawRow {
                    fields: std::mem::take(&mut fields),
                    missing_quotes: false,
                });
                line_started = false;
            }
            _ => {
                i += 1;
            }
        }
    }
    let missing_quotes = in_quotes;
    if in_quotes {
        if let Some(s) = owned.as_mut() {
            let seg = &text[start..];
            s.push_str(seg);
        } else {
            owned = Some(text[start..].to_string());
        }
    } else if let Some(s) = owned.as_mut() {
        if start < i {
            let seg = &text[start..i];
            s.push_str(seg);
        }
    }
    if line_started || !fields.is_empty() || owned.is_some() || start < i {
        fields.push(take_field!(i));
        rows.push(RawRow {
            fields,
            missing_quotes,
        });
    }
    rows
}

pub fn parse_csv(input: &[u8]) -> Result<CsvParseResult, String> {
    // The controller decodes as UTF-8 (`buffer.toString('utf-8')`),
    // which replaces invalid sequences with U+FFFD rather than
    // throwing. Lossy conversion is the exact equivalent.
    let text_owned = String::from_utf8_lossy(input);
    let text = text_owned.strip_prefix('\u{feff}').unwrap_or(&text_owned);

    let (delim, detected) = detect_delimiter(text);
    let mut errors: Vec<CsvError> = Vec::new();
    if !detected {
        errors.push(CsvError {
            kind: "Delimiter".into(),
            code: "UndetectableDelimiter".into(),
            message: "Unable to auto-detect delimiting character; defaulted to ','".into(),
            row: 0,
        });
    }

    let raw = tokenize(text, delim);
    // skipEmptyLines: drop rows that are a single empty field.
    let mut rows = raw
        .into_iter()
        .filter(|r| !(r.fields.len() == 1 && r.fields[0].is_empty() && !r.missing_quotes));

    let header = match rows.next() {
        Some(h) => h,
        None => {
            return Ok(CsvParseResult {
                fields: vec![],
                delimiter: (delim as char).to_string(),
                data: vec![],
                errors,
            })
        }
    };

    // transformHeader: trim; duplicate headers renamed `X`, `X_1`, …
    let mut seen: HashMap<String, usize> = HashMap::new();
    let mut fields: Vec<String> = Vec::with_capacity(header.fields.len());
    for h in &header.fields {
        let name = h.trim().to_string();
        let count = seen.entry(name.clone()).or_insert(0);
        if *count == 0 {
            fields.push(name);
        } else {
            fields.push(format!("{name}_{count}"));
        }
        *count += 1;
    }

    let mut data = Vec::new();
    for (idx, row) in rows.enumerate() {
        if row.missing_quotes {
            errors.push(CsvError {
                kind: "Quotes".into(),
                code: "MissingQuotes".into(),
                message: "Quoted field unterminated".into(),
                row: idx + 1, // Papa counts the header here (probed).
            });
        }
        if row.fields.len() < fields.len() {
            errors.push(CsvError {
                kind: "FieldMismatch".into(),
                code: "TooFewFields".into(),
                message: format!(
                    "Too few fields: expected {} fields but parsed {}",
                    fields.len(),
                    row.fields.len()
                ),
                row: idx,
            });
        } else if row.fields.len() > fields.len() {
            errors.push(CsvError {
                kind: "FieldMismatch".into(),
                code: "TooManyFields".into(),
                message: format!(
                    "Too many fields: expected {} fields but parsed {}",
                    fields.len(),
                    row.fields.len()
                ),
                row: idx,
            });
        }
        let mut values: Vec<Option<String>> = Vec::with_capacity(fields.len());
        let mut iter = row.fields.into_iter();
        for _ in 0..fields.len() {
            values.push(iter.next());
        }
        let extra: Vec<String> = iter.collect();
        data.push(CsvRow { values, extra });
    }

    Ok(CsvParseResult {
        fields,
        delimiter: (delim as char).to_string(),
        data,
        errors,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn parse(s: &str) -> CsvParseResult {
        parse_csv(s.as_bytes()).unwrap()
    }

    #[test]
    fn bom_crlf_and_quoted() {
        let r = parse("\u{feff}ID,Name\r\n1,\"a\nb\"\"c\"\r\n2,plain");
        assert_eq!(r.fields, ["ID", "Name"]);
        assert_eq!(r.data[0].values[1].as_deref(), Some("a\nb\"c"));
        assert_eq!(r.data[1].values[0].as_deref(), Some("2"));
        assert!(r.errors.is_empty());
    }

    #[test]
    fn too_few_absent_keys_and_too_many_extra() {
        let r = parse("ID,SKU,Name\n1,A\n2,B,x,extra1,extra2");
        assert_eq!(r.data[0].values[2], None);
        assert_eq!(r.data[1].extra[0], "extra1");
        assert_eq!(r.errors[0].code, "TooFewFields");
        assert_eq!(r.errors[0].row, 0);
        assert_eq!(r.errors[1].code, "TooManyFields");
        assert_eq!(
            r.errors[1].message,
            "Too many fields: expected 3 fields but parsed 5"
        );
    }

    #[test]
    fn empty_lines_skipped_but_commas_row_kept() {
        let r = parse("ID,SKU\n\n1,A\n,,\n2,B\n");
        assert_eq!(r.data.len(), 3);
        assert_eq!(r.data[1].values[0].as_deref(), Some(""));
        assert_eq!(r.data[1].extra[0], "");
    }

    #[test]
    fn semicolon_autodetect_and_duplicate_headers() {
        let r = parse("ID;ID\n1;2");
        assert_eq!(r.delimiter, ";");
        assert_eq!(r.fields, ["ID", "ID_1"]);
        assert_eq!(r.data[0].values[1].as_deref(), Some("2"));
    }

    #[test]
    fn unterminated_quote_is_critical_missing_quotes() {
        let r = parse("ID,Name\n1,\"abc");
        assert_eq!(r.data[0].values[1].as_deref(), Some("abc"));
        assert_eq!(r.errors[0].code, "MissingQuotes");
        assert_eq!(r.errors[0].row, 1);
    }

    #[test]
    fn header_trim_values_untrimmed_trailing_comma() {
        let r = parse(" ID , SKU ,\n 1 , A ,");
        assert_eq!(r.fields, ["ID", "SKU", ""]);
        assert_eq!(r.data[0].values[0].as_deref(), Some(" 1 "));
        assert_eq!(r.data[0].values[2].as_deref(), Some(""));
    }

    #[test]
    fn empty_and_single_column() {
        let r = parse("");
        assert!(r.data.is_empty());
        assert_eq!(r.errors[0].code, "UndetectableDelimiter");
        let r = parse("ID,SKU");
        assert!(r.data.is_empty() && r.errors.is_empty());
    }

    #[test]
    fn linebreak_detection_matches_papa() {
        // CRLF file: lone LF is data.
        let r = parse("ID,SKU\r\n1,A\n2,B");
        assert_eq!(r.data.len(), 1);
        assert_eq!(r.data[0].values[1].as_deref(), Some("A\n2"));
        assert_eq!(r.data[0].extra[0], "B");
        // LF file: CR of a later CRLF stays in the field.
        let r = parse("ID,SKU\n1,A\r\n2,B");
        assert_eq!(r.data[0].values[1].as_deref(), Some("A\r"));
        // CR-only file parses as rows.
        let r = parse("ID,SKU\r1,A\r2,B");
        assert_eq!(r.data.len(), 2);
    }

    #[test]
    fn invalid_utf8_lossy_like_node() {
        let r = parse_csv(b"ID,Name\n1,\xff\xfe").unwrap();
        assert_eq!(r.data[0].values[1].as_deref(), Some("\u{fffd}\u{fffd}"));
    }
}
