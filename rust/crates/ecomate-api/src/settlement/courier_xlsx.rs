//! Minimal XLSX reader (shared strings + first worksheet,
//! cached values only; formulas never evaluated). Node
//! evidence: parsing/xlsx.reader.ts contract, header row 1.

use std::collections::HashMap;
use std::io::Read;

use super::dto::ApiError;

fn xml_unescape(s: &str) -> String {
    s.replace("&lt;", "<")
        .replace("&gt;", ">")
        .replace("&quot;", "\"")
        .replace("&apos;", "'")
        .replace("&amp;", "&")
}

/// Text between <t...>...</t> occurrences concatenated.
fn xml_texts(xml: &str) -> String {
    let mut out = String::new();
    let mut rest = xml;
    while let Some(start) = rest.find("<t") {
        let Some(gt) = rest[start..].find('>') else {
            break;
        };
        let body = &rest[start + gt + 1..];
        let Some(end) = body.find("</t>") else { break };
        out.push_str(&xml_unescape(&body[..end]));
        rest = &body[end + 4..];
    }
    out
}

fn zip_entries(bytes: &[u8]) -> Result<HashMap<String, Vec<u8>>, ApiError> {
    let bad = || ApiError::bad("Unable to read the uploaded spreadsheet file");
    // Local-header scan (stored + deflate), sizes from headers;
    // data-descriptor entries fall back to central directory.
    let mut out = HashMap::new();
    let mut pos = 0usize;
    while pos + 30 <= bytes.len() && &bytes[pos..pos + 4] == b"PK\x03\x04" {
        let u16le = |o: usize| u16::from_le_bytes([bytes[o], bytes[o + 1]]) as usize;
        let u32le = |o: usize| {
            u32::from_le_bytes([bytes[o], bytes[o + 1], bytes[o + 2], bytes[o + 3]]) as usize
        };
        let method = u16le(pos + 8);
        let comp_size = u32le(pos + 18);
        let name_len = u16le(pos + 26);
        let extra_len = u16le(pos + 28);
        let name_start = pos + 30;
        let data_start = name_start + name_len + extra_len;
        if data_start > bytes.len() {
            break;
        }
        let name = String::from_utf8_lossy(&bytes[name_start..name_start + name_len]).into_owned();
        if comp_size == 0 {
            break; // descriptor-style: handled below via central dir
        }
        let data_end = (data_start + comp_size).min(bytes.len());
        let raw = &bytes[data_start..data_end];
        let data = match method {
            0 => raw.to_vec(),
            8 => {
                let mut v = Vec::new();
                flate2::read::DeflateDecoder::new(raw)
                    .read_to_end(&mut v)
                    .map_err(|_| bad())?;
                v
            }
            _ => return Err(bad()),
        };
        out.insert(name, data);
        pos = data_end;
    }
    if out.is_empty() {
        // Central directory walk for descriptor-style zips.
        let mut i = 0usize;
        while i + 46 <= bytes.len() {
            if &bytes[i..i + 4] != b"PK\x01\x02" {
                i += 1;
                continue;
            }
            let u16le = |o: usize| u16::from_le_bytes([bytes[o], bytes[o + 1]]) as usize;
            let u32le = |o: usize| {
                u32::from_le_bytes([bytes[o], bytes[o + 1], bytes[o + 2], bytes[o + 3]]) as usize
            };
            let method = u16le(i + 10);
            let comp_size = u32le(i + 20);
            let name_len = u16le(i + 28);
            let extra_len = u16le(i + 30);
            let comment_len = u16le(i + 32);
            let local = u32le(i + 42);
            let name = String::from_utf8_lossy(&bytes[i + 46..i + 46 + name_len]).into_owned();
            if local + 30 <= bytes.len() && &bytes[local..local + 4] == b"PK\x03\x04" {
                let ln = u16le(local + 26);
                let le = u16le(local + 28);
                let ds = local + 30 + ln + le;
                let de = (ds + comp_size).min(bytes.len());
                if ds <= bytes.len() {
                    let raw = &bytes[ds..de];
                    let data = match method {
                        0 => raw.to_vec(),
                        8 => {
                            let mut v = Vec::new();
                            flate2::read::DeflateDecoder::new(raw)
                                .read_to_end(&mut v)
                                .map_err(|_| bad())?;
                            v
                        }
                        _ => return Err(bad()),
                    };
                    out.insert(name, data);
                }
            }
            i += 46 + name_len + extra_len + comment_len;
        }
    }
    if out.is_empty() {
        return Err(bad());
    }
    Ok(out)
}

/// Minimal XLSX reader: shared strings + first worksheet,
/// header row 1 (xlsx.reader.ts contract; cached values only,
/// formulas never evaluated).
pub fn parse_xlsx(bytes: &[u8]) -> Result<(Vec<String>, Vec<Vec<String>>), ApiError> {
    let entries = zip_entries(bytes)?;
    let shared: Vec<String> = entries
        .get("xl/sharedStrings.xml")
        .map(|b| {
            let xml = String::from_utf8_lossy(b);
            xml.split("<si>")
                .skip(1)
                .map(|si| xml_texts(si.split("</si>").next().unwrap_or_default()))
                .collect()
        })
        .unwrap_or_default();
    let sheet = entries
        .get("xl/worksheets/sheet1.xml")
        .or_else(|| {
            entries
                .iter()
                .filter(|(k, _)| k.starts_with("xl/worksheets/") && k.ends_with(".xml"))
                .min_by(|a, b| a.0.cmp(b.0))
                .map(|(_, v)| v)
        })
        .ok_or_else(|| ApiError::bad("Unable to read the uploaded spreadsheet file"))?;
    let xml = String::from_utf8_lossy(sheet);
    let col_of = |r: &str| -> usize {
        r.chars()
            .take_while(|c| c.is_ascii_alphabetic())
            .fold(0usize, |acc, c| acc * 26 + (c as usize - 'A' as usize + 1))
            - 1
    };
    let mut rows: Vec<Vec<String>> = Vec::new();
    for row_xml in xml.split("<row").skip(1) {
        let row_xml = row_xml.split("</row>").next().unwrap_or_default();
        let mut cells: Vec<String> = Vec::new();
        for cell in row_xml.split("<c ").skip(1) {
            let cell = cell.split("</c>").next().unwrap_or_default();
            let attr = |name: &str| -> Option<String> {
                let pat = format!("{name}=\"");
                cell.split(&pat)
                    .nth(1)
                    .and_then(|s| s.split('"').next())
                    .map(str::to_string)
            };
            let col = attr("r").map(|r| col_of(&r)).unwrap_or(cells.len());
            let value = if attr("t").as_deref() == Some("s") {
                cell.split("<v>")
                    .nth(1)
                    .and_then(|s| s.split("</v>").next())
                    .and_then(|s| s.trim().parse::<usize>().ok())
                    .and_then(|i| shared.get(i).cloned())
                    .unwrap_or_default()
            } else if attr("t").as_deref() == Some("inlineStr") {
                xml_texts(cell)
            } else {
                cell.split("<v>")
                    .nth(1)
                    .and_then(|s| s.split("</v>").next())
                    .map(|s| xml_unescape(s.trim()))
                    .unwrap_or_default()
            };
            if cells.len() <= col {
                cells.resize(col + 1, String::new());
            }
            cells[col] = value;
        }
        rows.push(cells);
    }
    let mut iter = rows
        .into_iter()
        .filter(|r| r.iter().any(|c| !c.trim().is_empty()));
    let headers = iter
        .next()
        .unwrap_or_default()
        .into_iter()
        .map(|h| h.trim().to_string())
        .collect();
    Ok((headers, iter.collect()))
}
