//! Wave 18 invoice file parsing (CSV/XLSX). Node evidence:
//! parsing/{descriptors,file-detector,normalizer,helpers,
//! invoice-parser.service}.ts. Money exact Decimal; invalid
//! money cells value 0 + proven=false (Node NaN, documented).

use std::collections::HashMap;
use std::str::FromStr;

use rust_decimal::Decimal;
use serde_json::{Map, Value, json};

use super::courier_xlsx::parse_xlsx;
use super::dto::ApiError;

// ── Provider descriptors + parsing ──

struct Desc {
    provider: &'static str,
    collected: &'static str,
    net: Option<&'static str>,
    charges: Option<&'static str>,
    billing: Option<&'static str>,
    components: &'static [(&'static str, i64)],
    net_rule: &'static str,
    kind_header: &'static str,
    kind_map: &'static [(&'static str, &'static str)],
    consignment: Option<&'static str>,
    display: Option<&'static str>,
    tracking: Option<&'static str>,
    identifier_order: &'static [&'static str],
    structure_only: bool,
    invoice_no_header: Option<&'static str>,
    date_header: Option<&'static str>,
}

const DESCS: &[Desc] = &[
    Desc {
        provider: "pathao",
        collected: "Collected_Amount",
        net: Some("Payout"),
        charges: Some("Final_Fee"),
        billing: None,
        components: &[
            ("COD_fee", 1),
            ("Delivery_Fee", 1),
            ("Additional_Charge", 1),
            ("Discount", -1),
            ("Compensation_Cost", -1),
            ("Promo_Discount", -1),
        ],
        net_rule: "declared_payout",
        kind_header: "Invoice type",
        kind_map: &[
            ("delivery", "DELIVERY"),
            ("partial_delivered", "DELIVERY"),
            ("insta_fee", "FEE_ONLY"),
            ("return", "RETURN"),
            ("return request", "RETURN"),
        ],
        consignment: Some("Consignment_ID"),
        display: Some("Merchant_Order_ID"),
        tracking: None,
        identifier_order: &["consignmentId", "displayId"],
        structure_only: false,
        invoice_no_header: None,
        date_header: Some("Created_Date"),
    },
    Desc {
        provider: "steadfast",
        collected: "COD Amount",
        net: None,
        charges: None,
        billing: None,
        components: &[("Shipping Charge", 1), ("COD Charge", 1)],
        net_rule: "collected_minus_charges",
        kind_header: "Delivery Status",
        kind_map: &[
            ("delivered", "DELIVERY"),
            ("partial_delivered", "DELIVERY"),
            ("returned", "RETURN"),
            ("return", "RETURN"),
            ("cancelled", "UNKNOWN"),
        ],
        consignment: None,
        display: None,
        tracking: Some("Tracking Code"),
        identifier_order: &["trackingCode", "orderId"],
        structure_only: false,
        invoice_no_header: None,
        date_header: Some("Created At"),
    },
    Desc {
        provider: "redx",
        collected: "Cash Collected",
        net: Some("Cash Paid"),
        charges: None,
        billing: None,
        components: &[],
        net_rule: "none",
        kind_header: "Parcel Id",
        kind_map: &[],
        consignment: None,
        display: None,
        tracking: None,
        identifier_order: &[],
        structure_only: true,
        invoice_no_header: None,
        date_header: None,
    },
    Desc {
        provider: "carrybee",
        collected: "Collected Amount",
        net: None,
        charges: Some("Total Fee"),
        billing: Some("Billing_amount"),
        components: &[("Billing_amount", 1)],
        net_rule: "billing_when_no_collection",
        kind_header: "Delivery_status",
        kind_map: &[
            ("delivered", "DELIVERY"),
            ("partial_delivered", "DELIVERY"),
            ("returned", "RETURN"),
            ("returned_rto", "RETURN"),
            ("cancelled", "UNKNOWN"),
        ],
        consignment: Some("Consignment_id"),
        display: Some("merchant_order_id"),
        tracking: None,
        identifier_order: &["consignmentId", "displayId"],
        structure_only: false,
        invoice_no_header: Some("Invoice_number"),
        date_header: Some("Invoiced_date"),
    },
];

/// One parsed row (normalizer.ts).
#[derive(Debug, Clone)]
pub struct ParsedRow {
    /// 1-based data row number.
    pub row_number: i64,
    /// DATA/FOOTER/UNKNOWN.
    pub row_class: String,
    /// DELIVERY/RETURN/...
    pub row_kind: String,
    /// Consignment id.
    pub consignment_id: Option<String>,
    /// Merchant order display id.
    pub display_id: Option<String>,
    /// Tracking code.
    pub tracking_code: Option<String>,
    /// Declared collected.
    pub collected: Decimal,
    /// Declared charges.
    pub charges: Decimal,
    /// Declared net.
    pub net: Decimal,
    /// Residual collected-charges-net.
    pub residual: Decimal,
    /// Component-vs-declared delta.
    pub arithmetic_delta: Decimal,
    /// Net rule proven for this row.
    pub proven: bool,
    /// Verbatim raw row.
    pub raw: Map<String, Value>,
}

/// Parsed invoice file.
#[derive(Debug)]
pub struct Parsed {
    /// Detected provider.
    pub provider: &'static str,
    /// Detection reason.
    pub reason: String,
    /// Headers.
    pub headers: Vec<String>,
    /// Rows.
    pub rows: Vec<ParsedRow>,
    /// Invoice no (in-file or filename stem).
    pub invoice_no: String,
    /// Invoice date ISO (filename or first date cell), if parseable.
    pub invoice_date: Option<String>,
    /// All data rows proven and not structure-only.
    pub proven: bool,
    /// Structure-only provider (redx).
    pub structure_only: bool,
    /// Blank lines skipped.
    pub blank_lines: i64,
    /// Identifier precedence.
    pub identifier_order: &'static [&'static str],
}

fn parse_money_cell(s: Option<&str>) -> (Decimal, bool) {
    let Some(s) = s else {
        return (Decimal::ZERO, true);
    };
    let t = s.trim().replace(',', "");
    if t.is_empty() || t == "-" {
        return (Decimal::ZERO, true);
    }
    match Decimal::from_str(&t) {
        Ok(d) => (d, true),
        Err(_) => (Decimal::ZERO, false),
    }
}

/// CSV reader: quotes, CRLF, BOM, blank-line count; first
/// non-empty row is the header (csv.reader.ts semantics).
pub fn parse_csv(text: &str) -> (Vec<String>, Vec<Vec<String>>, i64) {
    let text = text.strip_prefix('\u{feff}').unwrap_or(text);
    let mut records: Vec<Vec<String>> = Vec::new();
    let (mut field, mut record, mut quoted) = (String::new(), Vec::new(), false);
    let mut chars = text.chars().peekable();
    while let Some(ch) = chars.next() {
        if quoted {
            if ch == '"' {
                if chars.peek() == Some(&'"') {
                    field.push('"');
                    chars.next();
                } else {
                    quoted = false;
                }
            } else {
                field.push(ch);
            }
        } else {
            match ch {
                '"' if field.is_empty() => quoted = true,
                ',' => record.push(std::mem::take(&mut field)),
                '\n' => {
                    record.push(std::mem::take(&mut field));
                    records.push(std::mem::take(&mut record));
                }
                '\r' => {}
                _ => field.push(ch),
            }
        }
    }
    if !field.is_empty() || !record.is_empty() {
        record.push(field);
        records.push(record);
    }
    let mut blank = 0i64;
    let mut iter = records.into_iter().filter(|r| {
        if r.iter().all(|c| c.trim().is_empty()) {
            blank += 1;
            false
        } else {
            true
        }
    });
    let headers = iter
        .next()
        .unwrap_or_default()
        .into_iter()
        .map(|h| h.trim().to_string())
        .collect();
    (headers, iter.collect(), blank)
}

fn detect(headers: &[String], filename: &str) -> Option<(&'static Desc, String)> {
    let norm: Vec<String> = headers.iter().map(|h| h.trim().to_lowercase()).collect();
    let has = |h: &str| norm.iter().any(|x| x == &h.to_lowercase());
    let sigs: [(&str, &[&str], &str); 4] = [
        (
            "pathao",
            &["Consignment_ID", "Payout", "Invoice type"],
            "pathao: Consignment_ID + Payout + Invoice type (17 cols, no footer)",
        ),
        (
            "carrybee",
            &["Consignment_id", "merchant_order_id", "Billing_amount"],
            "carrybee: Consignment_id + merchant_order_id + Billing_amount",
        ),
        (
            "redx",
            &["Parcel Id", "Cash Paid"],
            "redx: Parcel Id + Cash Paid (quoted header row 2; footer-only file)",
        ),
        (
            "steadfast",
            &["COD Amount", "COD Charge"],
            "steadfast: COD Amount + COD Charge (xlsx, but header signature also matches CSV shape)",
        ),
    ];
    for (provider, hs, note) in sigs {
        if hs.iter().all(|h| has(h)) {
            return DESCS
                .iter()
                .find(|d| d.provider == provider)
                .map(|d| (d, note.to_string()));
        }
    }
    let fnl = filename.to_lowercase();
    for (provider, test) in [
        ("pathao", fnl.contains("pathao")),
        (
            "steadfast",
            fnl.contains("steadfast") || fnl.contains("sfc-"),
        ),
        ("redx", fnl.contains("redx")),
        ("carrybee", fnl.contains("carrybee")),
    ] {
        if test {
            return DESCS
                .iter()
                .find(|d| d.provider == provider)
                .map(|d| (d, format!("filename fallback: {provider}")));
        }
    }
    None
}

/// Parse an uploaded invoice file (CSV or XLSX) with active
/// column aliases applied post-detection (invoice-parser.ts).
pub fn parse_file(
    bytes: &[u8],
    filename: &str,
    mime: Option<&str>,
    aliases: &[(String, String, String)],
) -> Result<Parsed, ApiError> {
    let lower = filename.to_lowercase();
    let is_xlsx = lower.ends_with(".xlsx")
        || lower.ends_with(".xls")
        || mime.is_some_and(|m| m.contains("spreadsheet"));
    let (mut headers, raw_rows, blank_lines) = if is_xlsx {
        let (h, r) = parse_xlsx(bytes)?;
        (h, r, 0)
    } else {
        parse_csv(&String::from_utf8_lossy(bytes))
    };
    let (desc, reason) = detect(&headers, filename).ok_or_else(|| {
        ApiError::bad(format!(
            "Unable to detect a known courier provider from headers of \"{filename}\". Headers: {}",
            serde_json::to_string(&headers).unwrap_or_default()
        ))
    })?;
    // Alias overrides: exactly one active alias per field, only
    // when the canonical header is absent (Node resolveAliases).
    let mut by_field: HashMap<&str, Vec<&str>> = HashMap::new();
    for (courier, source, field) in aliases {
        if courier == desc.provider {
            by_field.entry(field).or_default().push(source);
        }
    }
    let target = |field: &str| -> Option<&'static str> {
        match field {
            "consignmentId" => desc.consignment,
            "displayId" | "orderId" => desc.display,
            "trackingCode" => desc.tracking,
            "collected" => Some(desc.collected),
            "net" => desc.net,
            "charges" => desc.charges,
            _ => None,
        }
    };
    let mut overrides: Vec<(String, String)> = Vec::new();
    for (field, sources) in by_field {
        let mut uniq: Vec<&str> = sources.clone();
        uniq.sort_unstable();
        uniq.dedup();
        if uniq.len() == 1
            && let Some(t) = target(field)
            && headers.iter().any(|h| h == uniq[0])
            && !headers.iter().any(|h| h == t)
        {
            overrides.push((uniq[0].to_string(), t.to_string()));
            headers.push(t.to_string());
        }
    }
    let cell = |row: &[String], header: &str, raw_headers: &[String]| -> Option<String> {
        if let Some(pos) = raw_headers.iter().position(|h| h == header) {
            return row.get(pos).cloned();
        }
        overrides
            .iter()
            .find(|(_, t)| t == header)
            .and_then(|(src, _)| {
                raw_headers
                    .iter()
                    .position(|h| h == src)
                    .and_then(|pos| row.get(pos).cloned())
            })
    };
    let orig_headers: Vec<String> = headers[..headers.len() - overrides.len()].to_vec();
    let mut rows = Vec::new();
    for (idx, raw_cells) in raw_rows.iter().enumerate() {
        let get = |h: Option<&str>| h.and_then(|h| cell(raw_cells, h, &orig_headers));
        let has_value = raw_cells.iter().any(|c| !c.trim().is_empty());
        let row_class = if desc.structure_only {
            "FOOTER"
        } else if !has_value {
            "UNKNOWN"
        } else {
            "DATA"
        };
        let is_data = row_class == "DATA";
        let kind_raw = get(Some(desc.kind_header)).unwrap_or_default();
        let mut row_kind = if row_class == "FOOTER" {
            "FOOTER".to_string()
        } else {
            desc.kind_map
                .iter()
                .find(|(k, _)| *k == kind_raw.trim().to_lowercase())
                .map(|(_, v)| v.to_string())
                .unwrap_or_else(|| "UNKNOWN".into())
        };
        let ident = |h: Option<&str>| get(h).filter(|s| !s.is_empty());
        let consignment_id = if desc.identifier_order.contains(&"consignmentId") {
            ident(desc.consignment)
        } else {
            None
        };
        let display_id = if desc.identifier_order.contains(&"displayId") {
            ident(desc.display)
        } else {
            None
        };
        let tracking_code = if desc.identifier_order.contains(&"trackingCode") {
            ident(desc.tracking)
        } else {
            None
        };
        let (collected, ok1) = if is_data {
            parse_money_cell(get(Some(desc.collected)).as_deref())
        } else {
            (Decimal::ZERO, true)
        };
        let component_sum: Decimal = desc
            .components
            .iter()
            .map(|(h, sign)| Decimal::from(*sign) * parse_money_cell(get(Some(h)).as_deref()).0)
            .sum();
        let (charges, ok2) = if !is_data {
            (Decimal::ZERO, true)
        } else if let Some(h) = desc.charges {
            parse_money_cell(get(Some(h)).as_deref())
        } else {
            (component_sum, true)
        };
        let (net, net_ok) = if !is_data {
            (Decimal::ZERO, true)
        } else {
            match desc.net_rule {
                "declared_payout" => parse_money_cell(get(desc.net).as_deref()),
                "collected_minus_charges" => (collected - charges, true),
                "billing_when_no_collection" => {
                    let (billing, ok) = parse_money_cell(get(desc.billing).as_deref());
                    if collected > Decimal::ZERO {
                        (Decimal::ZERO, false)
                    } else if collected == Decimal::ZERO {
                        (-billing, ok)
                    } else {
                        (Decimal::ZERO, false)
                    }
                }
                _ => (Decimal::ZERO, false),
            }
        };
        if desc.provider == "carrybee" && collected == Decimal::ZERO && is_data {
            row_kind = "BILLING_ONLY".into();
        }
        let arithmetic_delta = if desc.charges.is_some() && is_data {
            component_sum - charges
        } else {
            Decimal::ZERO
        };
        let residual = collected - charges - net;
        let proven = if !is_data {
            true
        } else {
            net_ok && ok1 && ok2 && desc.net_rule != "none" && residual.abs() <= Decimal::new(5, 2)
        };
        let mut raw = Map::new();
        for (i, h) in orig_headers.iter().enumerate() {
            raw.insert(
                h.clone(),
                json!(raw_cells.get(i).cloned().unwrap_or_default()),
            );
        }
        rows.push(ParsedRow {
            row_number: idx as i64 + 1,
            row_class: row_class.into(),
            row_kind,
            consignment_id,
            display_id,
            tracking_code,
            collected,
            charges,
            net,
            residual,
            arithmetic_delta,
            proven,
            raw,
        });
    }
    let proven = desc.provider != "redx"
        && rows
            .iter()
            .filter(|r| r.row_class == "DATA")
            .all(|r| r.proven);
    let invoice_no = desc
        .invoice_no_header
        .and_then(|h| {
            let vals: Vec<String> = raw_rows
                .iter()
                .filter_map(|r| cell(r, h, &orig_headers))
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty())
                .collect();
            let mut uniq = vals.clone();
            uniq.sort();
            uniq.dedup();
            if uniq.len() == 1 {
                uniq.into_iter().next()
            } else {
                None
            }
        })
        .unwrap_or_else(|| {
            filename
                .rsplit_once('.')
                .map(|(stem, _)| stem.to_string())
                .unwrap_or_else(|| filename.to_string())
        });
    let invoice_date = filename_date(filename).or_else(|| {
        desc.date_header
            .and_then(|h| raw_rows.first().and_then(|r| cell(r, h, &orig_headers)))
            .and_then(|v| parse_date_cell(&v))
    });
    Ok(Parsed {
        provider: desc.provider,
        reason,
        headers,
        rows,
        invoice_no,
        invoice_date,
        proven,
        structure_only: desc.structure_only,
        blank_lines,
        identifier_order: desc.identifier_order,
    })
}

fn filename_date(filename: &str) -> Option<String> {
    let b = filename.as_bytes();
    for i in 0..b.len().saturating_sub(9) {
        let s = &filename[i..i + 10];
        if s.as_bytes()[4] == b'-'
            && s.as_bytes()[7] == b'-'
            && s.chars().filter(|c| *c != '-').all(|c| c.is_ascii_digit())
        {
            return Some(format!("{s}T00:00:00.000Z"));
        }
    }
    None
}

fn parse_date_cell(v: &str) -> Option<String> {
    let v = v.trim();
    if v.len() >= 10 && v.as_bytes().get(4) == Some(&b'-') {
        return Some(format!("{}T00:00:00.000Z", &v[..10]));
    }
    None
}

#[cfg(test)]
#[allow(clippy::unwrap_used)]
mod tests {
    use super::super::courier_logic::{RowCtx, correction_entry, eval_row, test_finance_rule};
    use super::*;

    #[test]
    fn pathao_csv_parse_and_rules() {
        let csv = "Consignment_ID,Merchant_Order_ID,Invoice type,Collected_Amount,Collectable_Amount,COD_fee,Delivery_Fee,Additional_Charge,Discount,Compensation_Cost,Promo_Discount,Final_Fee,Payout,Recipient_Name,Recipient_Phone,Created_Date,Store_name\n\
            C1,ORD-1,delivery,1000,1000,10,60,0,0,0,0,70,930,A,01,2026-09-26,Store\n\
            C2,ORD-2,return,0,500,0,60,0,0,0,0,60,-60,B,02,2026-09-26,Store\n";
        let p = parse_file(csv.as_bytes(), "pathao.csv", None, &[]).unwrap();
        assert_eq!(p.provider, "pathao");
        assert_eq!(p.rows.len(), 2);
        assert!(p.proven);
        assert_eq!(p.rows[0].net, Decimal::from(930));
        assert_eq!(p.rows[1].row_kind, "RETURN");
        let findings = eval_row(&RowCtx {
            row_class: "DATA".into(),
            row_kind: "RETURN".into(),
            has_identifier: true,
            matched: true,
            effective_net: Decimal::from(-60),
            ..Default::default()
        });
        assert_eq!(findings[0].id, "NEGATIVE_PAYOUT_VALID");
    }

    #[test]
    fn carrybee_unproven_when_collected() {
        let csv = "Consignment_id,merchant_order_id,Collectable Amount,Collected Amount,COD_fee,Delivery_fee,Additional_charge,Discount,Total Fee,Compensation,Adjustment,Billing_amount,Delivery_status,Payout_method,Payment_status,Invoice_number,Created_date,Delivered_date,Invoiced_date,Weight,Delivered_by_hub_name,Recipient Name,Recipient Phone\n\
            CB1,ORD-9,500,500,0,0,0,0,60,0,0,60,delivered,bank,paid,INV1,2026-01-01,,2026-01-02,1,Hub,A,01\n";
        let p = parse_file(csv.as_bytes(), "carrybee.csv", None, &[]).unwrap();
        assert!(!p.proven);
        assert_eq!(p.invoice_no, "INV1");
    }

    #[test]
    fn correction_and_finance_test() {
        let r = correction_entry(
            Decimal::ZERO,
            Decimal::from(10),
            Decimal::ZERO,
            None,
            Decimal::from(100),
        );
        assert!(r.rejected);
        let v = test_finance_rule(&json!({"netRule": "collected_minus_charges",
            "sample": {"collected": 1000, "charges": 70, "net": 930}}));
        assert_eq!(v["ok"], json!(true));
        assert_eq!(v["net"], json!(930));
    }
}
