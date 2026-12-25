//! PapaParse-compatible CSV parsing for the exact config Node uses
//! (`header: true, skipEmptyLines: true, transformHeader: trim`):
//! delimiter + line-ending guessing, quoted fields (escaped quotes,
//! spaces after closing quote), MissingQuotes / InvalidQuotes /
//! UndetectableDelimiter / TooFewFields / TooManyFields errors with
//! Papa's codes and messages, BOM strip, duplicate-header renaming
//! (`SKU`, `SKU_1`, ...), `__parsed_extra` overflow dropped from the
//! row map (Node consumers never read it).
use std::collections::{HashMap, HashSet};

#[derive(Debug, Clone)]
pub(super) struct CsvError {
    pub code: &'static str,
    pub message: String,
    pub row: Option<usize>,
}

#[derive(Debug, Clone, Default)]
pub(super) struct CsvRow {
    fields: HashMap<String, String>,
}

impl CsvRow {
    pub fn get(&self, key: &str) -> Option<&str> {
        self.fields.get(key).map(String::as_str)
    }
    pub fn set(&mut self, key: &str, value: String) {
        self.fields.insert(key.to_string(), value);
    }
}

#[derive(Debug)]
pub(super) struct ParsedCsv {
    pub headers: Vec<String>,
    pub rows: Vec<CsvRow>,
    pub errors: Vec<CsvError>,
}

impl ParsedCsv {
    /// Node: critical = every error except field-count mismatches;
    /// first critical message aborts the import.
    pub fn critical_error(&self) -> Option<&CsvError> {
        self.errors
            .iter()
            .find(|e| e.code != "TooFewFields" && e.code != "TooManyFields")
    }
}

/// Papa guessLineEndings (quoted spans removed first, 1MB cap).
fn guess_line_endings(input: &str) -> &'static str {
    let capped: String = input.chars().take(1024 * 1024).collect();
    // Remove "..." spans (non-greedy, across lines).
    let mut stripped = String::with_capacity(capped.len());
    let mut chars = capped.chars().peekable();
    while let Some(c) = chars.next() {
        if c == '"' {
            for inner in chars.by_ref() {
                if inner == '"' {
                    break;
                }
            }
        } else {
            stripped.push(c);
        }
    }
    let r: Vec<&str> = stripped.split('\r').collect();
    let n: Vec<&str> = stripped.split('\n').collect();
    let n_first = n.len() > 1 && n[0].len() < r[0].len();
    if r.len() == 1 || n_first {
        return "\n";
    }
    let num_with_n = r.iter().filter(|s| s.starts_with('\n')).count();
    if num_with_n * 2 >= r.len() {
        "\r\n"
    } else {
        "\r"
    }
}

struct RawParse {
    data: Vec<Vec<String>>,
    errors: Vec<CsvError>,
}

/// Papa Parser core (no comments, quoteChar = escapeChar = '"').
/// `preview` caps returned rows like Papa (guess uses 10).
fn parse_raw(input: &str, delim: char, newline: &str, preview: Option<usize>) -> RawParse {
    let mut data: Vec<Vec<String>> = Vec::new();
    let mut errors: Vec<CsvError> = Vec::new();
    if input.is_empty() {
        return RawParse { data, errors };
    }
    // Fast mode: no quotes anywhere.
    if !input.contains('"') {
        let rows: Vec<&str> = input.split(newline).collect();
        for (i, row) in rows.iter().enumerate() {
            data.push(row.split(delim).map(str::to_string).collect());
            if let Some(p) = preview
                && i >= p
            {
                data.truncate(p);
                break;
            }
        }
        return RawParse { data, errors };
    }

    let bytes = input.as_bytes();
    let len = bytes.len();
    let nl = newline.as_bytes();
    let find = |needle: &[u8], from: usize| -> Option<usize> {
        if from > len || needle.is_empty() || needle.len() > len {
            return None;
        }
        (from..=len - needle.len()).find(|&i| &bytes[i..i + needle.len()] == needle)
    };
    let delim_b = [delim as u8]; // guessed delimiters are all ASCII
    let mut cursor = 0usize;
    let mut row: Vec<String> = Vec::new();
    let mut next_delim = find(&delim_b, cursor);
    let mut next_newline = find(nl, cursor);

    // Extra spaces between a closing quote and `index`, Papa rule:
    // only when the whole span is whitespace (trimStart empty).
    let extra_spaces = |quote_search: usize, index: Option<usize>| -> usize {
        match index {
            Some(idx) if idx > quote_search + 1 => {
                let between = &input[quote_search + 1..idx];
                if !between.is_empty() && between.trim_start().is_empty() {
                    between.len()
                } else {
                    0
                }
            }
            _ => 0,
        }
    };

    'outer: loop {
        if cursor < len && bytes[cursor] == b'"' {
            // Quoted field.
            let mut quote_search = cursor;
            cursor += 1; // skip opening quote
            loop {
                quote_search = match find(b"\"", quote_search + 1) {
                    Some(q) => q,
                    None => {
                        errors.push(CsvError {
                            code: "MissingQuotes",
                            message: "Quoted field unterminated".into(),
                            row: Some(data.len()),
                        });
                        row.push(input[cursor..].replace("\"\"", "\""));
                        data.push(row);
                        return RawParse { data, errors };
                    }
                };
                if quote_search == len - 1 {
                    // Closing quote at EOF.
                    row.push(input[cursor..quote_search].replace("\"\"", "\""));
                    data.push(row);
                    return RawParse { data, errors };
                }
                if bytes[quote_search + 1] == b'"' {
                    quote_search += 1; // escaped quote, part of data
                    continue;
                }
                if next_delim.is_some_and(|d| d < quote_search + 1) {
                    next_delim = find(&delim_b, quote_search + 1);
                }
                if next_newline.is_some_and(|d| d < quote_search + 1) {
                    next_newline = find(nl, quote_search + 1);
                }
                let check_up_to = match (next_newline, next_delim) {
                    (None, d) => d,
                    (Some(n), None) => Some(n),
                    (Some(n), Some(d)) => Some(n.min(d)),
                };
                let spaces = extra_spaces(quote_search, check_up_to);
                let after = quote_search + 1 + spaces;
                if after < len && bytes[after] == delim as u8 {
                    row.push(input[cursor..quote_search].replace("\"\"", "\""));
                    cursor = after + 1;
                    if next_delim.is_some_and(|d| d < cursor) {
                        next_delim = find(&delim_b, cursor);
                    }
                    if next_newline.is_some_and(|d| d < cursor) {
                        next_newline = find(nl, cursor);
                    }
                    continue 'outer;
                }
                let spaces_nl = extra_spaces(quote_search, next_newline);
                let after_nl = quote_search + 1 + spaces_nl;
                if input[after_nl..].starts_with(newline) {
                    row.push(input[cursor..quote_search].replace("\"\"", "\""));
                    cursor = after_nl + newline.len();
                    data.push(std::mem::take(&mut row));
                    next_newline = find(nl, cursor);
                    if next_delim.is_some_and(|d| d < cursor) {
                        next_delim = find(&delim_b, cursor);
                    }
                    if let Some(p) = preview
                        && data.len() >= p
                    {
                        return RawParse { data, errors };
                    }
                    continue 'outer;
                }
                errors.push(CsvError {
                    code: "InvalidQuotes",
                    message: "Trailing quote on quoted field is malformed".into(),
                    row: Some(data.len()),
                });
                quote_search += 1;
            }
        }
        // Unquoted: delimiter before newline = end of field.
        if let Some(d) = next_delim
            && (next_newline.is_none_or(|n| d < n))
        {
            row.push(input[cursor..d].to_string());
            cursor = d + 1;
            next_delim = find(&delim_b, cursor);
            continue;
        }
        if let Some(n) = next_newline {
            row.push(input[cursor..n].to_string());
            cursor = n + newline.len();
            data.push(std::mem::take(&mut row));
            next_newline = find(nl, cursor);
            if let Some(p) = preview
                && data.len() >= p
            {
                return RawParse { data, errors };
            }
            continue;
        }
        break;
    }
    row.push(input[cursor..].to_string());
    data.push(row);
    RawParse { data, errors }
}

fn is_empty_line(row: &[String]) -> bool {
    row.len() == 1 && row[0].is_empty()
}

/// Papa guessDelimiter: lowest field-count delta wins, average
/// field count > 1.99 required, ties broken by higher average.
fn guess_delimiter(input: &str, newline: &str) -> Option<char> {
    let mut best: Option<(char, usize, f64)> = None; // delim, delta, avg
    for delim in [',', '\t', '|', ';', '\u{1e}', '\u{1f}'] {
        let preview = parse_raw(input, delim, newline, Some(10));
        let mut delta = 0usize;
        let mut avg = 0f64;
        let mut empty = 0usize;
        let mut prev: Option<usize> = None;
        for row in &preview.data {
            if is_empty_line(row) {
                empty += 1;
                continue;
            }
            let count = row.len();
            avg += count as f64;
            match prev {
                None => prev = Some(count),
                Some(p) if count > 0 => {
                    delta += count.abs_diff(p);
                    prev = Some(count);
                }
                _ => {}
            }
        }
        if !preview.data.is_empty() {
            avg /= (preview.data.len() - empty) as f64;
        }
        if avg > 1.99
            && best.is_none_or(|(_, best_delta, max_avg)| {
                delta < best_delta || (delta == best_delta && avg > max_avg)
            })
        {
            best = Some((delim, delta, avg));
        }
    }
    best.map(|(d, _, _)| d)
}

/// Full Papa.parse with Node's import config.
pub(super) fn parse_csv(input: &str) -> ParsedCsv {
    let newline = guess_line_endings(input);
    let (delim, delim_error) = match guess_delimiter(input, newline) {
        Some(d) => (d, false),
        None => (',', true),
    };
    let raw = parse_raw(input, delim, newline, None);
    let mut errors = raw.errors;
    if delim_error {
        // Papa adds this after parser errors, before field mismatch.
        errors.push(CsvError {
            code: "UndetectableDelimiter",
            message: "Unable to auto-detect delimiting character; defaulted to ','".into(),
            row: None,
        });
    }
    let mut data: Vec<Vec<String>> = raw.data.into_iter().filter(|r| !is_empty_line(r)).collect();
    if data.is_empty() {
        return ParsedCsv {
            headers: Vec::new(),
            rows: Vec::new(),
            errors,
        };
    }
    // Header row: BOM strip + trim (transformHeader) + dup rename.
    let header_row = data.remove(0);
    let mut headers: Vec<String> = Vec::with_capacity(header_row.len());
    let mut counts: HashMap<String, usize> = HashMap::new();
    let mut used: HashSet<String> = header_row
        .iter()
        .map(|h| h.trim_start_matches('\u{feff}').trim().to_string())
        .collect();
    for raw_header in &header_row {
        let header = raw_header.trim_start_matches('\u{feff}').trim().to_string();
        match counts.get(&header) {
            None => {
                counts.insert(header.clone(), 1);
                used.insert(header.clone());
                headers.push(header);
            }
            Some(&n) => {
                let mut suffix = n;
                let mut renamed = format!("{header}_{suffix}");
                while used.contains(&renamed) {
                    suffix += 1;
                    renamed = format!("{header}_{suffix}");
                }
                used.insert(renamed.clone());
                counts.insert(header, suffix + 1);
                headers.push(renamed);
            }
        }
    }
    let mut rows = Vec::with_capacity(data.len());
    for (i, row_source) in data.iter().enumerate() {
        let mut fields = HashMap::new();
        for (j, value) in row_source.iter().enumerate() {
            if j < headers.len() {
                fields.insert(headers[j].clone(), value.clone());
            }
        }
        if row_source.len() > headers.len() {
            errors.push(CsvError {
                code: "TooManyFields",
                message: format!(
                    "Too many fields: expected {} fields but parsed {}",
                    headers.len(),
                    row_source.len()
                ),
                row: Some(i),
            });
        } else if row_source.len() < headers.len() {
            errors.push(CsvError {
                code: "TooFewFields",
                message: format!(
                    "Too few fields: expected {} fields but parsed {}",
                    headers.len(),
                    row_source.len()
                ),
                row: Some(i),
            });
        }
        rows.push(CsvRow { fields });
    }
    ParsedCsv {
        headers,
        rows,
        errors,
    }
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]
mod tests {
    use super::*;

    #[test]
    fn basic_quoted_and_crlf() {
        let p = parse_csv("SKU,Name\r\nA,\"B, \"\"C\"\"\"\r\nD,E\r\n");
        assert_eq!(p.headers, vec!["SKU", "Name"]);
        assert_eq!(p.rows.len(), 2);
        assert_eq!(p.rows[0].get("Name"), Some("B, \"C\""));
        assert!(p.errors.is_empty());
    }

    #[test]
    fn single_column_is_undetectable() {
        let p = parse_csv("SKU\nABC\n");
        assert_eq!(p.critical_error().unwrap().code, "UndetectableDelimiter");
        assert_eq!(p.rows[0].get("SKU"), Some("ABC"));
    }

    #[test]
    fn semicolon_and_tab_guess() {
        assert_eq!(parse_csv("SKU;Name\nA;B\n").rows[0].get("Name"), Some("B"));
        assert_eq!(
            parse_csv("SKU\tName\nA\tB\n").rows[0].get("Name"),
            Some("B")
        );
    }

    #[test]
    fn field_mismatch_non_critical() {
        let p = parse_csv("SKU,Name,Price\nA,B\nC,D,E,F\n");
        assert!(p.critical_error().is_none());
        assert_eq!(p.errors[0].code, "TooFewFields");
        assert_eq!(p.errors[1].code, "TooManyFields");
        assert_eq!(p.rows[1].get("Price"), Some("E"));
    }

    #[test]
    fn missing_and_invalid_quotes() {
        let p = parse_csv("SKU,Name\nA,\"unclosed\n");
        assert_eq!(p.critical_error().unwrap().code, "MissingQuotes");
        let p = parse_csv("SKU,Name\nA,\"B\"x,C\n");
        assert_eq!(p.critical_error().unwrap().code, "InvalidQuotes");
    }

    #[test]
    fn bom_dup_headers_empty_lines() {
        let p = parse_csv("\u{feff} SKU ,SKU\n\nA,B\n\n");
        assert_eq!(p.headers, vec!["SKU", "SKU_1"]);
        assert_eq!(p.rows.len(), 1);
        assert_eq!(p.rows[0].get("SKU_1"), Some("B"));
    }

    #[test]
    fn quoted_newline_and_spaces_after_quote() {
        let p = parse_csv("SKU,Name\nA,\"line1\nline2\" \nB,C\n");
        assert_eq!(p.rows[0].get("Name"), Some("line1\nline2"));
        assert_eq!(p.rows.len(), 2);
        assert!(p.errors.is_empty());
    }
}
