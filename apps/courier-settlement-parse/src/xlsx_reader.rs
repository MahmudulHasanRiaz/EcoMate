//! Streaming port of `parsing/xlsx.reader.ts` (exceljs-hardened).
//!
//! Same untrusted-parse hardening, in the same order, before any
//! sheet byte is inflated:
//! - 25 MB compressed cap + PK magic check.
//! - ZIP central-directory pre-scan (declared sizes, total ratio
//!   above 200 fail-closed, entry-name traversal/absolute/NUL rejection,
//!   macro refusal) — ported check-for-check from `prescanXlsxZip`.
//! - Sheet count from `xl/workbook.xml` alone (one bounded entry,
//!   inflated through `Read::take`, never the whole file).
//! - Sheet / column / row caps (MAX_SHEETS / MAX_COLUMNS /
//!   MAX_DATA_ROWS), first worksheet only.
//!
//! Sheet data then streams cell-by-cell through calamine 0.40's
//! `worksheet_cells_reader` (row order, no whole-sheet load; shared
//! strings are cached in memory, as exceljs `sharedStrings: 'cache'`
//! also does, bounded by the prescan's 150 MB declared cap).
//!
//! Cell-text parity with exceljs `cell.text` (measured on the TS
//! side 2026-12-08, see EXCELJS_HARDENED.md + pilot README):
//! - Numbers: `cell.text` does NOT apply numFmt, so JS
//!   `String(number)` matches — reproduced by `js_number_to_string`.
//! - Booleans: `TRUE`/`FALSE`. Errors: the `#DIV/0!`-style token.
//! - Formula cells: cached value, no evaluation (both readers).
//! - Serial dates: exceljs renders `Date.toString()` (local-zone
//!   text); we render the same instant as ISO-8601 UTC
//!   (`2025-08-06T09:32:43.000Z`). `parseDate` yields the identical
//!   instant either way, so finance parity is exact; only the
//!   verbatim `raw` string differs in format. This is the one
//!   documented representation gap, inherited from the kuramajs
//!   pilot's findings — closing it would mean emulating the Node
//!   process zone's `Date.toString()` including its zone name.
//! - Explicit-empty cells: exceljs keeps a `""` key for a `<c>`
//!   present-but-empty in the XML; calamine cannot distinguish
//!   explicit-empty from absent, so such a trailing key may be
//!   absent here. Finance is unaffected (`parseMoney('')` ===
//!   `parseMoney(undefined)` === 0); verbatim `raw` key presence
//!   differs for those rows only. Same gap the pilot measured.

use crate::helpers::{epoch_ms, iso_from_epoch_ms, js_number_to_string, js_trim};
use crate::types::RawRow;
use calamine::{DataRef, Reader, Xlsx};
use std::io::{Cursor, Read};

// courier-settlement.constants.ts (§13 ingestion caps)
pub const MAX_UPLOAD_BYTES: usize = 25 * 1024 * 1024;
pub const MAX_DATA_ROWS: usize = 100_000;
pub const MAX_COLUMNS: usize = 200;
pub const MAX_SHEETS: usize = 10;
pub const MAX_XLSX_UNCOMPRESSED_BYTES: u64 = 150 * 1024 * 1024;
pub const MAX_COMPRESSION_RATIO: f64 = 200.0;
const MAX_ZIP_ENTRIES: usize = 5_000;
const RATIO_CHECK_MIN_UNCOMPRESSED_BYTES: u64 = 1024 * 1024;

pub struct ParsedXlsx {
    pub fields: Vec<Option<String>>,
    pub rows: Vec<RawRow>,
    pub sheet_name: String,
}

#[derive(Debug)]
pub struct CdEntry {
    name: String,
    method: u16,
    compressed_size: u32,
    uncompressed_size: u32,
    local_header_offset: u32,
}

/// Walk the ZIP central directory without decompressing anything.
/// Error strings match the TS reader so logs/alerts read the same
/// whichever engine parsed the file.
fn central_directory(buffer: &[u8]) -> Result<Vec<CdEntry>, String> {
    if buffer.len() > MAX_UPLOAD_BYTES {
        return Err(format!(
            "XLSX: file size {} exceeds the {} MB cap",
            buffer.len(),
            MAX_UPLOAD_BYTES / 1024 / 1024
        ));
    }
    if buffer.len() < 4
        || buffer[0] != 0x50
        || buffer[1] != 0x4b
        || ![0x03, 0x05, 0x07].contains(&buffer[2])
        || ![0x04, 0x06, 0x08].contains(&buffer[3])
    {
        return Err("XLSX: not a ZIP archive (missing PK magic bytes)".to_string());
    }
    let tail_start = buffer.len().saturating_sub(65557 + 22);
    let mut eocd: Option<usize> = None;
    let mut i = buffer.len() - 22;
    loop {
        if buffer[i] == 0x50
            && buffer[i + 1] == 0x4b
            && buffer[i + 2] == 0x05
            && buffer[i + 3] == 0x06
        {
            eocd = Some(i);
            break;
        }
        if i == tail_start {
            break;
        }
        i -= 1;
    }
    let eocd =
        eocd.ok_or("XLSX: truncated or malformed ZIP (End Of Central Directory not found)")?;
    let u16le = |off: usize| -> u16 { u16::from_le_bytes([buffer[off], buffer[off + 1]]) };
    let u32le = |off: usize| -> u32 {
        u32::from_le_bytes([
            buffer[off],
            buffer[off + 1],
            buffer[off + 2],
            buffer[off + 3],
        ])
    };
    let total_entries = u16le(eocd + 10) as usize;
    let cd_size = u32le(eocd + 12) as usize;
    let cd_offset = u32le(eocd + 16) as usize;
    if total_entries > MAX_ZIP_ENTRIES {
        return Err(format!(
            "XLSX: ZIP entry count {total_entries} exceeds safety cap {MAX_ZIP_ENTRIES}"
        ));
    }
    if cd_offset + cd_size > buffer.len() {
        return Err(
            "XLSX: truncated or malformed ZIP (central directory out of bounds)".to_string(),
        );
    }
    let mut entries = Vec::with_capacity(total_entries);
    let mut offset = cd_offset;
    for _ in 0..total_entries {
        if offset + 46 > buffer.len() || u32le(offset) != 0x0201_4b50 {
            return Err(
                "XLSX: truncated or malformed ZIP (bad central-directory entry)".to_string(),
            );
        }
        let name_len = u16le(offset + 28) as usize;
        let extra_len = u16le(offset + 30) as usize;
        let comment_len = u16le(offset + 32) as usize;
        let name_start = offset + 46;
        if name_start + name_len > buffer.len() {
            return Err("XLSX: truncated or malformed ZIP (entry name out of bounds)".to_string());
        }
        let name = String::from_utf8_lossy(&buffer[name_start..name_start + name_len]).into_owned();
        entries.push(CdEntry {
            name,
            method: u16le(offset + 10),
            compressed_size: u32le(offset + 20),
            uncompressed_size: u32le(offset + 24),
            local_header_offset: u32le(offset + 42),
        });
        offset = name_start + name_len + extra_len + comment_len;
    }
    Ok(entries)
}

/// `prescanXlsxZip`: fail closed on unsafe names, macros, declared
/// size/ratio overflows — before a single byte of XML is inflated.
pub fn prescan_xlsx_zip(buffer: &[u8]) -> Result<Vec<CdEntry>, String> {
    let entries = central_directory(buffer)?;
    let mut total_compressed: u64 = 0;
    let mut total_uncompressed: u64 = 0;
    let mut has_macros = false;
    for entry in &entries {
        let name = &entry.name;
        let drive_letter = name.len() >= 2
            && name.as_bytes()[1] == b':'
            && name.as_bytes()[0].is_ascii_alphabetic();
        if name.contains('\0')
            || name.starts_with('/')
            || name.starts_with('\\')
            || drive_letter
            || name.split(['\\', '/']).any(|part| part == "..")
        {
            return Err(format!(
                "XLSX: unsafe ZIP entry name \"{name}\" (absolute path / traversal)"
            ));
        }
        let lower = name.to_ascii_lowercase();
        if lower == "xl/vbaproject.bin" || lower.starts_with("xl/vba/") {
            has_macros = true;
        }
        if entry.uncompressed_size as u64 > MAX_XLSX_UNCOMPRESSED_BYTES {
            return Err(format!(
                "XLSX: ZIP entry \"{name}\" declares {} uncompressed bytes, above the {} cap",
                entry.uncompressed_size, MAX_XLSX_UNCOMPRESSED_BYTES
            ));
        }
        total_compressed += entry.compressed_size as u64;
        total_uncompressed += entry.uncompressed_size as u64;
    }
    if total_uncompressed > MAX_XLSX_UNCOMPRESSED_BYTES {
        return Err(format!(
            "XLSX: declared uncompressed total {total_uncompressed} exceeds the {MAX_XLSX_UNCOMPRESSED_BYTES} cap"
        ));
    }
    let ratio = total_uncompressed as f64 / total_compressed.max(1) as f64;
    if total_uncompressed >= RATIO_CHECK_MIN_UNCOMPRESSED_BYTES && ratio > MAX_COMPRESSION_RATIO {
        return Err(format!(
            "XLSX: compression ratio {:.1} exceeds the {} cap (declared {} bytes from {} compressed)",
            ratio, MAX_COMPRESSION_RATIO as u64, total_uncompressed, total_compressed
        ));
    }
    if has_macros {
        return Err("XLSX: macro workbook refused (xl/vbaProject.bin present)".to_string());
    }
    Ok(entries)
}

/// `countXlsxSheets`: count `<sheet` in `xl/workbook.xml` alone,
/// inflating only that one bounded entry.
fn count_xlsx_sheets(buffer: &[u8], entries: &[CdEntry]) -> Result<usize, String> {
    let entry = entries
        .iter()
        .find(|e| e.name == "xl/workbook.xml")
        .ok_or("XLSX: xl/workbook.xml not found in archive")?;
    if entry.uncompressed_size > 1024 * 1024 {
        return Err("XLSX: workbook.xml declares over 1 MB — refusing to inspect".to_string());
    }
    let lh = entry.local_header_offset as usize;
    let u16le = |off: usize| -> u16 { u16::from_le_bytes([buffer[off], buffer[off + 1]]) };
    let u32le = |off: usize| -> u32 {
        u32::from_le_bytes([
            buffer[off],
            buffer[off + 1],
            buffer[off + 2],
            buffer[off + 3],
        ])
    };
    if lh + 30 > buffer.len() || u32le(lh) != 0x0403_4b50 {
        return Err("XLSX: bad local header for xl/workbook.xml".to_string());
    }
    let data_start = lh + 30 + u16le(lh + 26) as usize + u16le(lh + 28) as usize;
    let data_end = data_start + entry.compressed_size as usize;
    if data_end > buffer.len() {
        return Err("XLSX: truncated xl/workbook.xml entry".to_string());
    }
    let raw = &buffer[data_start..data_end];
    let xml = match entry.method {
        0 => String::from_utf8_lossy(raw).into_owned(),
        8 => {
            // Real-size limiter: a lying central directory cannot make
            // us inflate past the declared bound (+1 to detect it).
            let mut decoder = flate2::read::DeflateDecoder::new(raw);
            let mut out = Vec::new();
            decoder
                .by_ref()
                .take(1024 * 1024 + 1)
                .read_to_end(&mut out)
                .map_err(|e| format!("XLSX: cannot inflate xl/workbook.xml: {e}"))?;
            if out.len() > 1024 * 1024 {
                return Err(
                    "XLSX: workbook.xml inflates over 1 MB — refusing to inspect".to_string(),
                );
            }
            String::from_utf8_lossy(&out).into_owned()
        }
        method => {
            return Err(format!(
                "XLSX: unsupported compression method {method} for xl/workbook.xml"
            ))
        }
    };
    Ok(count_sheet_tags(&xml))
}

/// TS: `xml.match(/<sheet(?=[\s/>])/g)`.
fn count_sheet_tags(xml: &str) -> usize {
    let bytes = xml.as_bytes();
    let mut count = 0;
    let mut i = 0;
    while i + 6 < bytes.len() {
        if &bytes[i..i + 6] == b"<sheet"
            && matches!(bytes[i + 6], b' ' | b'\t' | b'\n' | b'\r' | b'/' | b'>')
        {
            count += 1;
            i += 6;
        } else {
            i += 1;
        }
    }
    count
}

fn cell_text(cell: &DataRef) -> String {
    match cell {
        DataRef::Empty => String::new(),
        DataRef::Int(n) => js_number_to_string(*n as f64),
        DataRef::Float(n) => js_number_to_string(*n),
        DataRef::String(s) => s.clone(),
        DataRef::SharedString(s) => s.to_string(),
        DataRef::Bool(b) => if *b { "TRUE" } else { "FALSE" }.to_string(),
        DataRef::DateTime(dt) => {
            let (y, mo, d, h, mi, s, milli) = dt.to_ymd_hms_milli();
            match epoch_ms(
                y as i64,
                mo as u32,
                d as u32,
                h as u32,
                mi as u32,
                s as u32,
                milli as u32,
                0,
            ) {
                Some(ms) => iso_from_epoch_ms(ms),
                // 1900-02-29 (Excel leap bug) has no civil date; keep
                // the wall-clock text rather than inventing an instant.
                None => format!("{y:04}-{mo:02}-{d:02} {h:02}:{mi:02}:{s:02}"),
            }
        }
        DataRef::DateTimeIso(s) | DataRef::DurationIso(s) => s.clone(),
        DataRef::Error(e) => format!("#{}", error_token(e)),
    }
}

fn error_token(e: &calamine::CellErrorType) -> &'static str {
    use calamine::CellErrorType::*;
    match e {
        Div0 => "DIV/0!",
        NA => "N/A",
        Name => "NAME?",
        Null => "NULL!",
        Num => "NUM!",
        Ref => "REF!",
        Value => "VALUE!",
        GettingData => "GETTING_DATA",
        Spill => "SPILL!",
        Calc => "CALC!",
        Field => "FIELD!",
        Blocked => "BLOCKED!",
        Connect => "CONNECT!",
        Busy => "BUSY!",
        Unknown => "UNKNOWN!",
        _ => "ERROR!",
    }
}

/// First worksheet only, header row 1, streamed cell-by-cell and
/// grouped into rows. Mirrors `parseXlsx` (which accumulates the
/// streaming batches) including the sparse `fields` slot 0.
pub fn parse_xlsx(buffer: &[u8]) -> Result<ParsedXlsx, String> {
    let entries = prescan_xlsx_zip(buffer)?;
    let sheet_count = count_xlsx_sheets(buffer, &entries)?;
    if sheet_count == 0 {
        return Err("XLSX: workbook has no worksheets".to_string());
    }
    if sheet_count > MAX_SHEETS {
        return Err(format!(
            "XLSX sheet count {sheet_count} exceeds safety cap {MAX_SHEETS}"
        ));
    }

    let mut workbook: Xlsx<Cursor<&[u8]>> =
        Xlsx::new(Cursor::new(buffer)).map_err(|e| format!("XLSX: {e}"))?;
    let sheet_names = workbook.sheet_names();
    let sheet_name = sheet_names
        .first()
        .cloned()
        .ok_or("XLSX: workbook has no worksheets")?;
    let mut reader = workbook
        .worksheet_cells_reader(&sheet_name)
        .map_err(|e| format!("XLSX: {e}"))?;

    // fields[col] with 1-based col; slot 0 stays None (JS undefined).
    let mut fields: Vec<Option<String>> = Vec::new();
    let mut header_seen = false;
    let mut rows: Vec<RawRow> = Vec::new();
    let mut current_row: Option<u32> = None;
    let mut current_cells: Vec<(u32, String)> = Vec::new();

    // Flush one grouped row. Returns Err on cap violations.
    fn flush(
        row_idx: u32,
        cells: &[(u32, String)],
        fields: &mut Vec<Option<String>>,
        header_seen: &mut bool,
        rows: &mut Vec<RawRow>,
    ) -> Result<(), String> {
        if row_idx == 0 {
            // Header row (headerRow = 1 in the TS caller).
            for (col, text) in cells {
                let idx = *col as usize + 1;
                if fields.len() <= idx {
                    fields.resize(idx + 1, None);
                }
                let trimmed = js_trim(text);
                fields[idx] = Some(if trimmed.is_empty() {
                    format!("#{idx}")
                } else {
                    trimmed.to_string()
                });
            }
            if fields.len() > MAX_COLUMNS {
                return Err(format!(
                    "XLSX column count {} exceeds safety cap {}",
                    fields.len(),
                    MAX_COLUMNS
                ));
            }
            *header_seen = true;
            return Ok(());
        }
        if !*header_seen {
            return Ok(());
        }
        if !cells.iter().any(|(_, t)| !js_trim(t).is_empty()) {
            return Ok(()); // purely-empty row: skipped, not counted
        }
        if rows.len() + 1 > MAX_DATA_ROWS {
            return Err(format!("XLSX row count exceeds safety cap {MAX_DATA_ROWS}"));
        }
        let mut row = RawRow::default();
        for (col, text) in cells {
            let idx = *col as usize + 1;
            let header = fields
                .get(idx)
                .cloned()
                .flatten()
                .unwrap_or_else(|| format!("#{idx}"));
            row.set(header, text.clone());
        }
        rows.push(row);
        Ok(())
    }

    while let Some(cell) = reader.next_cell().map_err(|e| format!("XLSX: {e}"))? {
        let (row_idx, col_idx) = cell.get_position();
        if current_row != Some(row_idx) {
            if let Some(prev) = current_row {
                flush(
                    prev,
                    &current_cells,
                    &mut fields,
                    &mut header_seen,
                    &mut rows,
                )?;
                current_cells.clear();
            }
            current_row = Some(row_idx);
        }
        // Column cap guard before grouping an absurd row: a cell at
        // col >= MAX_COLUMNS in the header trips the TS length check;
        // in data rows it would key as #<col> — bound it the same way
        // the import layer's MAX_COLUMNS header check would.
        if col_idx as usize >= MAX_COLUMNS && row_idx == 0 {
            return Err(format!(
                "XLSX column count {} exceeds safety cap {}",
                col_idx as usize + 2,
                MAX_COLUMNS
            ));
        }
        current_cells.push((col_idx, cell_text(cell.get_value())));
    }
    if let Some(prev) = current_row {
        flush(
            prev,
            &current_cells,
            &mut fields,
            &mut header_seen,
            &mut rows,
        )?;
    }

    Ok(ParsedXlsx {
        fields,
        rows,
        sheet_name,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn prescan_rejects_non_zip_and_oversize() {
        assert!(prescan_xlsx_zip(b"not a zip")
            .unwrap_err()
            .contains("PK magic"));
        let big = vec![0u8; MAX_UPLOAD_BYTES + 1];
        assert!(prescan_xlsx_zip(&big).unwrap_err().contains("MB cap"));
    }

    #[test]
    fn sheet_tag_counting() {
        assert_eq!(
            count_sheet_tags("<sheets><sheet name=\"a\"/><sheet/></sheets>"),
            2
        );
        assert_eq!(count_sheet_tags("<sheetPr/><sheetViews/>"), 0);
    }
}
