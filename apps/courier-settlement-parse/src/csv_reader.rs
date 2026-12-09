//! Streaming port of `parsing/csv.reader.ts` (papaparse).
//!
//! The Node reader materialises the whole file three times over
//! (`buffer.toString('utf8')`, papaparse's `data` array, then the
//! header-keyed rows). This reader streams records through one
//! reused `ByteRecord` buffer: parse memory is O(record) plus the
//! output rows the caller contract requires.
//!
//! Papaparse semantics reproduced:
//! - Delimiter auto-detection (papaparse guesses when none is set;
//!   the TS reader never sets one). Candidates and order match
//!   papaparse: `,` `\t` `|` `;` RS US.
//! - RFC-4180 quoting with `""` escapes, quoted newlines, CRLF/CR/LF.
//! - Blank records (empty or all-whitespace cells) are skipped and
//!   counted (`blankLineCount`, the §13 anomaly signal) — including
//!   before the header (RedX's blank first line).
//! - First non-blank record is the header, cells trimmed.
//! - Ragged rows: extra cells keyed `#<index>`, missing cells absent
//!   (not empty strings), duplicate headers overwrite in place.
//! - Invalid UTF-8 becomes U+FFFD per field, like
//!   `buffer.toString('utf8')` (lossy), never an error.
//! - `preview: MAX_LINES + 1` truncation and the MAX_COLUMNS throw
//!   placement (only once a data row is seen) match the TS reader.
//!
//! Divergence, fail-closed: papaparse tolerates malformed quoting
//! (stray quote mid-field, unterminated quote) and keeps going; the
//! `csv` crate errors on some of those shapes. An error here makes
//! the adapter fall back to the Node parser, so a malformed file is
//! still parsed by papaparse exactly as today — never misparsed.

use crate::helpers::js_trim;
use crate::types::RawRow;

const MAX_LINES: usize = 500_000;
const MAX_COLUMNS: usize = 200;

pub struct ParsedCsv {
    pub fields: Vec<Option<String>>,
    pub rows: Vec<RawRow>,
    pub blank_line_count: usize,
}

pub fn parse_csv(bytes: &[u8]) -> Result<ParsedCsv, String> {
    let delimiter = sniff_delimiter(bytes);
    let mut reader = csv::ReaderBuilder::new()
        .has_headers(false)
        .flexible(true)
        .delimiter(delimiter)
        .quoting(true)
        .double_quote(true)
        // Papaparse does not treat backslash as an escape.
        .escape(None)
        .trim(csv::Trim::None)
        .from_reader(bytes);

    let mut fields: Vec<Option<String>> = Vec::new();
    let mut rows: Vec<RawRow> = Vec::new();
    // The csv crate silently skips empty lines instead of yielding
    // them, so blankLineCount needs its own quote-aware scan (below).
    // Records the crate does yield that are blank only because every
    // cell is whitespace (e.g. ",,") are counted in the loop; the
    // scan covers empty/whitespace-only lines, so the loop must not
    // recount a single-cell blank record.
    let mut blank_line_count = count_blank_lines(bytes, delimiter);
    let mut record = csv::ByteRecord::new();
    let mut records_seen = 0usize;

    loop {
        // papaparse `preview: MAX_LINES + 1` — silent truncation.
        if records_seen > MAX_LINES {
            break;
        }
        let has = reader
            .read_byte_record(&mut record)
            .map_err(|e| format!("CSV parse error: {e}"))?;
        if !has {
            break;
        }
        records_seen += 1;

        let cells: Vec<String> = record
            .iter()
            .map(|c| String::from_utf8_lossy(c).into_owned())
            .collect();
        let blank = cells.is_empty() || cells.iter().all(|c| js_trim(c).is_empty());
        if blank {
            if cells.len() > 1 {
                blank_line_count += 1;
            }
            continue;
        }
        if fields.is_empty() {
            fields = cells.iter().map(|h| Some(js_trim(h).to_string())).collect();
            continue;
        }
        if fields.len() > MAX_COLUMNS {
            return Err(format!(
                "CSV column count {} exceeds safety cap {}",
                fields.len(),
                MAX_COLUMNS
            ));
        }
        let mut row = RawRow::default();
        for (i, val) in cells.into_iter().enumerate() {
            let col = fields
                .get(i)
                .cloned()
                .flatten()
                .unwrap_or_else(|| format!("#{i}"));
            row.set(col, val);
        }
        rows.push(row);
    }

    Ok(ParsedCsv {
        fields,
        rows,
        blank_line_count,
    })
}

/// Papaparse's `guessDelimiter`, replicated: preview the first 10
/// records per candidate (`,`, tab, `|`, `;`, RS, US); a candidate
/// qualifies only when its average field count exceeds 1.99 (so a
/// 2-column tab file is NOT guessed as tab — papaparse keeps comma,
/// and so do we); lowest field-count delta wins, average breaks
/// ties. Field counts are delimiters outside quotes + 1 per record,
/// records split quote-aware; the trailing empty record papaparse
/// yields for a final newline is included in the preview.
fn sniff_delimiter(bytes: &[u8]) -> u8 {
    const CANDIDATES: [u8; 6] = [b',', b'\t', b'|', b';', 0x1e, 0x1f];
    let records = preview_records(bytes, 10);
    let mut best: Option<u8> = None;
    let mut best_delta = usize::MAX;
    let mut max_avg = 0.0f64;
    for cand in CANDIDATES {
        let mut delta = 0usize;
        let mut avg = 0.0f64;
        let mut prev: Option<usize> = None;
        for record in &records {
            let field_count = count_outside_quotes(record, cand) + 1;
            avg += field_count as f64;
            match prev {
                None => prev = Some(field_count),
                Some(p) if field_count > 0 => {
                    delta += field_count.abs_diff(p);
                    prev = Some(field_count);
                }
                _ => {}
            }
        }
        if !records.is_empty() {
            avg /= records.len() as f64;
        }
        if avg > 1.99
            && (best.is_none() || delta < best_delta || (delta == best_delta && avg > max_avg))
        {
            best_delta = delta;
            best = Some(cand);
            max_avg = avg;
        }
    }
    best.unwrap_or(b',')
}

/// First `limit` raw records (quote-aware line splitting). A final
/// newline yields a trailing empty record, as papaparse does.
fn preview_records(bytes: &[u8], limit: usize) -> Vec<String> {
    let text = String::from_utf8_lossy(&bytes[..bytes.len().min(64 * 1024)]);
    let mut records = Vec::new();
    let mut current = String::new();
    let mut in_quotes = false;
    let mut chars = text.chars().peekable();
    while let Some(c) = chars.next() {
        if in_quotes {
            current.push(c);
            if c == '"' {
                if chars.peek() == Some(&'"') {
                    current.push(chars.next().unwrap());
                } else {
                    in_quotes = false;
                }
            }
            continue;
        }
        match c {
            '"' => {
                in_quotes = true;
                current.push(c);
            }
            '\n' => {
                records.push(std::mem::take(&mut current));
                if records.len() >= limit {
                    return records;
                }
            }
            '\r' => {
                if chars.peek() == Some(&'\n') {
                    chars.next();
                }
                records.push(std::mem::take(&mut current));
                if records.len() >= limit {
                    return records;
                }
            }
            _ => current.push(c),
        }
    }
    records.push(current);
    records.truncate(limit);
    records
}

/// Count blank records papaparse would yield: empty / whitespace-only
/// lines outside quoted fields, PLUS the trailing empty record a
/// final newline produces (`"A,B\n1,2\n"` counts 1 blank in Node;
/// measured against papaparse 2026-12-09).
fn count_blank_lines(bytes: &[u8], delimiter: u8) -> usize {
    let mut count = 0;
    let mut in_quotes = false;
    let mut field_start = true;
    let mut line_has_content = false;
    let mut ended_with_terminator = false;
    let mut i = 0;
    while i < bytes.len() {
        let b = bytes[i];
        if in_quotes {
            ended_with_terminator = false;
            if b == b'"' {
                if i + 1 < bytes.len() && bytes[i + 1] == b'"' {
                    i += 1; // escaped quote
                } else {
                    in_quotes = false;
                }
            }
            i += 1;
            continue;
        }
        match b {
            b'"' if field_start => {
                in_quotes = true;
                line_has_content = true;
                field_start = false;
                ended_with_terminator = false;
            }
            b'\n' | b'\r' => {
                if !line_has_content {
                    count += 1;
                }
                line_has_content = false;
                field_start = true;
                ended_with_terminator = true;
                if b == b'\r' && i + 1 < bytes.len() && bytes[i + 1] == b'\n' {
                    i += 1; // CRLF is one terminator
                }
            }
            _ => {
                ended_with_terminator = false;
                if b == delimiter {
                    field_start = true;
                    line_has_content = true;
                } else {
                    if !matches!(b, b' ' | b'\t' | 0x0B | 0x0C) {
                        line_has_content = true;
                    }
                    if b != b' ' && b != b'\t' {
                        field_start = false;
                    }
                }
            }
        }
        i += 1;
    }
    if ended_with_terminator {
        count += 1; // papaparse's trailing [""] record
    }
    count
}

fn count_outside_quotes(line: &str, delim: u8) -> usize {
    let mut count = 0;
    let mut in_quotes = false;
    let bytes = line.as_bytes();
    let mut i = 0;
    while i < bytes.len() {
        match bytes[i] {
            b'"' => {
                if in_quotes && i + 1 < bytes.len() && bytes[i + 1] == b'"' {
                    i += 1;
                } else {
                    in_quotes = !in_quotes;
                }
            }
            b if b == delim && !in_quotes => count += 1,
            _ => {}
        }
        i += 1;
    }
    count
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn blank_lines_header_and_ragged_rows() {
        let csv = "\n\"A\",\"B\"\n\"1\",\"2\"\n\n\"3\"\n\"4\",\"5\",\"6\"\n";
        let parsed = parse_csv(csv.as_bytes()).unwrap();
        assert_eq!(parsed.blank_line_count, 3); // leading + middle + trailing record
        assert_eq!(parsed.fields.len(), 2);
        assert_eq!(parsed.rows.len(), 3);
        assert_eq!(parsed.rows[0].get("A"), Some("1"));
        // Ragged short: missing cell absent, not "".
        assert_eq!(parsed.rows[1].get("B"), None);
        // Ragged long: extra cell keyed #2.
        assert_eq!(parsed.rows[2].get("#2"), Some("6"));
    }

    #[test]
    fn quoted_newline_and_escaped_quote() {
        let csv = "A,B\n\"x\ny\",\"say \"\"hi\"\"\"\n";
        let parsed = parse_csv(csv.as_bytes()).unwrap();
        assert_eq!(parsed.rows[0].get("A"), Some("x\ny"));
        assert_eq!(parsed.rows[0].get("B"), Some("say \"hi\""));
    }

    #[test]
    fn semicolon_delimiter_sniffed_like_papaparse() {
        let csv = "A;B;C\n1;2;3\n4;5;6\n";
        let parsed = parse_csv(csv.as_bytes()).unwrap();
        assert_eq!(parsed.fields.len(), 3);
        assert_eq!(parsed.rows[1].get("C"), Some("6"));
    }

    #[test]
    fn bom_header_trimmed_and_lossy_utf8() {
        let mut bytes = vec![0xEF, 0xBB, 0xBF];
        bytes.extend_from_slice(b"A,B\n\xff,2\n");
        let parsed = parse_csv(&bytes).unwrap();
        assert_eq!(parsed.fields[0].as_deref(), Some("A"));
        assert_eq!(parsed.rows[0].get("A"), Some("\u{FFFD}"));
    }

    #[test]
    fn duplicate_headers_overwrite_in_place() {
        let parsed = parse_csv(b"A,A\n1,2\n").unwrap();
        assert_eq!(parsed.rows[0].pairs.len(), 1);
        assert_eq!(parsed.rows[0].get("A"), Some("2"));
    }
}
