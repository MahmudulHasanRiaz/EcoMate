//! Minimal XLSX writer for the POS sales export (Node
//! pos-analytics.service.ts buildExport, ExcelJS). Stored
//! (uncompressed) zip entries + inline strings: no new deps,
//! deterministic bytes. Layout/styles mirror Node exactly:
//! title/summary/header/detail/total rows, BDT number format,
//! bold labels, F2F2F2 summary fill, column widths, autoFilter
//! on the header row, frozen pane below it.

#[derive(Clone, Debug, PartialEq)]
pub(super) enum Cell {
    Empty,
    Text(String),
    Num(f64),
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub(super) enum Style {
    Normal,
    Title,
    LabelFill,
    Fill,
    Money,
    MoneyFill,
}

impl Style {
    /// Index into cellXfs in styles_xml (order fixed there).
    fn xf(self) -> usize {
        match self {
            Style::Normal => 0,
            Style::Title => 1,
            Style::LabelFill => 2,
            Style::Fill => 3,
            Style::Money => 4,
            Style::MoneyFill => 5,
        }
    }
}

pub(super) type Row = Vec<(Cell, Style)>;

fn xml_escape(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    for c in s.chars() {
        match c {
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            '"' => out.push_str("&quot;"),
            '\'' => out.push_str("&apos;"),
            // XML 1.0 forbids most C0 controls; ExcelJS drops/rejects
            // them too. Tab/newline/CR stay.
            c if (c as u32) < 0x20 && !matches!(c, '\t' | '\n' | '\r') => {}
            c => out.push(c),
        }
    }
    out
}

fn col_name(mut idx: usize) -> String {
    // 0-based -> A..Z, AA..
    let mut name = Vec::new();
    loop {
        name.push(b'A' + (idx % 26) as u8);
        if idx < 26 {
            break;
        }
        idx = idx / 26 - 1;
    }
    name.reverse();
    String::from_utf8(name).unwrap_or_default()
}

fn num_text(v: f64) -> String {
    if !v.is_finite() || v == 0.0 {
        return "0".into();
    }
    // Shortest round-trip form (Rust Display for f64).
    format!("{v}")
}

const WIDTHS: [u32; 12] = [18, 12, 8, 18, 16, 30, 6, 16, 14, 16, 14, 12];
/// 1-based header row: 4 title + blank + 7 summary + blank.
pub(super) const HEADER_ROW: usize = 14;

fn sheet_xml(rows: &[Row]) -> String {
    let mut s = String::with_capacity(4096 + rows.len() * 256);
    s.push_str(
        r#"<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetViews><sheetView workbookViewId="0"><pane ySplit="14" topLeftCell="A15" activePane="bottomLeft" state="frozen"/><selection pane="bottomLeft" activeCell="A15" sqref="A15"/></sheetView></sheetViews><cols>"#,
    );
    for (i, w) in WIDTHS.iter().enumerate() {
        s.push_str(&format!(
            r#"<col min="{}" max="{}" width="{w}" customWidth="1"/>"#,
            i + 1,
            i + 1
        ));
    }
    s.push_str("</cols><sheetData>");
    for (r, row) in rows.iter().enumerate() {
        let rn = r + 1;
        if row
            .iter()
            .all(|(c, st)| *c == Cell::Empty && *st == Style::Normal)
        {
            continue; // blank separator rows (5 and 13)
        }
        s.push_str(&format!(r#"<row r="{rn}">"#));
        for (c, (cell, style)) in row.iter().enumerate() {
            let addr = format!("{}{rn}", col_name(c));
            let xf = style.xf();
            match cell {
                Cell::Empty => {
                    if xf != 0 {
                        s.push_str(&format!(r#"<c r="{addr}" s="{xf}"/>"#));
                    }
                }
                Cell::Text(t) => {
                    s.push_str(&format!(
                        r#"<c r="{addr}" s="{xf}" t="inlineStr"><is><t xml:space="preserve">{}</t></is></c>"#,
                        xml_escape(t)
                    ));
                }
                Cell::Num(v) => {
                    s.push_str(&format!(
                        r#"<c r="{addr}" s="{xf}"><v>{}</v></c>"#,
                        num_text(*v)
                    ));
                }
            }
        }
        s.push_str("</row>");
    }
    s.push_str(&format!(
        r#"</sheetData><autoFilter ref="A{HEADER_ROW}:L{HEADER_ROW}"/></worksheet>"#
    ));
    s
}

fn styles_xml() -> String {
    // numFmt 164 = Node BDT '৳#,##0.00'. Fonts: 0 normal,
    // 1 bold, 2 bold 14 (title). Fills: 0 none, 1 gray125
    // (required), 2 solid FFF2F2F2 (Node summaryFill).
    // cellXfs order matches Style::xf.
    r#"<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><numFmts count="1"><numFmt numFmtId="164" formatCode="৳#,##0.00"/></numFmts><fonts count="3"><font><sz val="11"/><name val="Calibri"/></font><font><b/><sz val="11"/><name val="Calibri"/></font><font><b/><sz val="14"/><name val="Calibri"/></font></fonts><fills count="3"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill><fill><patternFill patternType="solid"><fgColor rgb="FFF2F2F2"/><bgColor rgb="FFF2F2F2"/></patternFill></fill></fills><borders count="1"><border/></borders><cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs><cellXfs count="6"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/><xf numFmtId="0" fontId="2" fillId="0" borderId="0" xfId="0" applyFont="1"/><xf numFmtId="0" fontId="1" fillId="2" borderId="0" xfId="0" applyFont="1" applyFill="1"/><xf numFmtId="0" fontId="0" fillId="2" borderId="0" xfId="0" applyFill="1"/><xf numFmtId="164" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/><xf numFmtId="164" fontId="1" fillId="2" borderId="0" xfId="0" applyNumberFormat="1" applyFont="1" applyFill="1"/></cellXfs><cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles></styleSheet>"#
        .to_string()
}

fn crc32(bytes: &[u8]) -> u32 {
    let mut crc: u32 = 0xFFFF_FFFF;
    for &b in bytes {
        crc ^= b as u32;
        for _ in 0..8 {
            crc = if crc & 1 != 0 {
                (crc >> 1) ^ 0xEDB8_8320
            } else {
                crc >> 1
            };
        }
    }
    !crc
}

/// Stored-entry zip (method 0). Fixed DOS timestamp
/// (1980-01-01) keeps bytes deterministic for tests/golden.
fn zip_stored(entries: &[(&str, &[u8])]) -> Vec<u8> {
    let mut out = Vec::new();
    let mut central = Vec::new();
    for (name, data) in entries {
        let offset = out.len() as u32;
        let crc = crc32(data);
        let size = data.len() as u32;
        // Local file header.
        out.extend_from_slice(b"PK\x03\x04");
        out.extend_from_slice(&20u16.to_le_bytes()); // version needed
        out.extend_from_slice(&0x0800u16.to_le_bytes()); // UTF-8 names
        out.extend_from_slice(&0u16.to_le_bytes()); // stored
        out.extend_from_slice(&0u16.to_le_bytes()); // mod time
        out.extend_from_slice(&0x21u16.to_le_bytes()); // 1980-01-01
        out.extend_from_slice(&crc.to_le_bytes());
        out.extend_from_slice(&size.to_le_bytes());
        out.extend_from_slice(&size.to_le_bytes());
        out.extend_from_slice(&(name.len() as u16).to_le_bytes());
        out.extend_from_slice(&0u16.to_le_bytes()); // extra len
        out.extend_from_slice(name.as_bytes());
        out.extend_from_slice(data);
        // Central directory entry.
        central.extend_from_slice(b"PK\x01\x02");
        central.extend_from_slice(&20u16.to_le_bytes()); // version made by
        central.extend_from_slice(&20u16.to_le_bytes()); // version needed
        central.extend_from_slice(&0x0800u16.to_le_bytes());
        central.extend_from_slice(&0u16.to_le_bytes());
        central.extend_from_slice(&0u16.to_le_bytes());
        central.extend_from_slice(&0x21u16.to_le_bytes());
        central.extend_from_slice(&crc.to_le_bytes());
        central.extend_from_slice(&size.to_le_bytes());
        central.extend_from_slice(&size.to_le_bytes());
        central.extend_from_slice(&(name.len() as u16).to_le_bytes());
        central.extend_from_slice(&0u16.to_le_bytes()); // extra
        central.extend_from_slice(&0u16.to_le_bytes()); // comment
        central.extend_from_slice(&0u16.to_le_bytes()); // disk
        central.extend_from_slice(&0u16.to_le_bytes()); // int attrs
        central.extend_from_slice(&0u32.to_le_bytes()); // ext attrs
        central.extend_from_slice(&offset.to_le_bytes());
        central.extend_from_slice(name.as_bytes());
    }
    let central_offset = out.len() as u32;
    let central_size = central.len() as u32;
    out.extend_from_slice(&central);
    out.extend_from_slice(b"PK\x05\x06");
    out.extend_from_slice(&0u16.to_le_bytes()); // disk
    out.extend_from_slice(&0u16.to_le_bytes()); // central disk
    out.extend_from_slice(&(entries.len() as u16).to_le_bytes());
    out.extend_from_slice(&(entries.len() as u16).to_le_bytes());
    out.extend_from_slice(&central_size.to_le_bytes());
    out.extend_from_slice(&central_offset.to_le_bytes());
    out.extend_from_slice(&0u16.to_le_bytes()); // comment len
    out
}

const CONTENT_TYPES: &str = r#"<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/><Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/><Override PartName="/docProps/core.xml" ContentType="application/vnd.openxmlformats-package.core-properties+xml"/></Types>"#;
const RELS: &str = r#"<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/><Relationship Id="rId2" Type="http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties" Target="docProps/core.xml"/></Relationships>"#;
const WORKBOOK: &str = r#"<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="POS Sales" sheetId="1" r:id="rId1"/></sheets></workbook>"#;
const WORKBOOK_RELS: &str = r#"<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/><Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/></Relationships>"#;
/// Node wb.creator = 'EcoMate POS'.
const CORE: &str = r#"<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:creator>EcoMate POS</dc:creator><cp:lastModifiedBy>EcoMate POS</cp:lastModifiedBy></cp:coreProperties>"#;

/// Build the .xlsx bytes for the assembled sheet rows.
pub(super) fn workbook_bytes(rows: &[Row]) -> Vec<u8> {
    let sheet = sheet_xml(rows);
    let styles = styles_xml();
    zip_stored(&[
        ("[Content_Types].xml", CONTENT_TYPES.as_bytes()),
        ("_rels/.rels", RELS.as_bytes()),
        ("docProps/core.xml", CORE.as_bytes()),
        ("xl/workbook.xml", WORKBOOK.as_bytes()),
        ("xl/_rels/workbook.xml.rels", WORKBOOK_RELS.as_bytes()),
        ("xl/worksheets/sheet1.xml", sheet.as_bytes()),
        ("xl/styles.xml", styles.as_bytes()),
    ])
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]
mod tests {
    use super::*;

    #[test]
    fn crc32_known_vector() {
        assert_eq!(crc32(b"123456789"), 0xCBF4_3926);
        assert_eq!(crc32(b""), 0);
    }

    #[test]
    fn col_names() {
        assert_eq!(col_name(0), "A");
        assert_eq!(col_name(11), "L");
        assert_eq!(col_name(26), "AA");
    }

    #[test]
    fn workbook_is_stored_zip_with_sheet() {
        let rows: Vec<Row> = vec![vec![(Cell::Text("POS Sales Report".into()), Style::Title)]];
        let bytes = workbook_bytes(&rows);
        assert_eq!(&bytes[0..4], b"PK\x03\x04");
        let text = String::from_utf8_lossy(&bytes);
        assert!(text.contains("xl/worksheets/sheet1.xml"));
        assert!(text.contains("POS Sales Report"));
        assert!(text.contains(r#"autoFilter ref="A14:L14""#));
        assert!(text.contains("৳#,##0.00"));
        // End-of-central-directory record present.
        assert!(bytes.windows(4).any(|w| w == b"PK\x05\x06"));
    }

    #[test]
    fn xml_escaping_and_controls() {
        assert_eq!(xml_escape("a<&>\"'b\u{1}c"), "a&lt;&amp;&gt;&quot;&apos;bc");
        assert_eq!(num_text(0.0), "0");
        assert_eq!(num_text(-0.0), "0");
        assert_eq!(num_text(12.5), "12.5");
    }
}
