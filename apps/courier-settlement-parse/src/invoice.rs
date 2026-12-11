//! Port of `parsing/file-detector.ts`, `parsing/normalizer.ts` and
//! `parsing/invoice-parser.service.ts` (`parseInvoiceFile`): detect →
//! read → alias → normalize → attach provenance. Pure function, no
//! DB, no side effects — same contract as the TS original.
//!
//! Fail-closed rules preserved exactly: RedX is structure-only and
//! never proven; CarryBee collected>0 is unproven (NaN net);
//! non-DATA rows carry no financial values. Nothing here applies
//! reconciliation findings — R4/R7 (and every other category) stay
//! human-disposition-only in the reconciliation layer, untouched by
//! this parser swap.

use crate::csv_reader::parse_csv;
use crate::descriptors::{descriptor, NetRule, Provider, ProviderDescriptor};
use crate::helpers::{iso_from_epoch_ms, js_trim, parse_date, parse_money, repair_double_encoding};
use crate::types::{
    ordered_map, ChargeComponent, JsNum, ParsedInvoice, ParsedMeta, ParsedRow, ParsedRowAnomaly,
    RawRow,
};
use crate::xlsx_reader::parse_xlsx;
use serde::Deserialize;
use std::collections::{BTreeMap, HashMap, HashSet};

const RESIDUAL_TOLERANCE: f64 = 0.05;
const ARITHMETIC_TOLERANCE: f64 = 1.0;

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ParseAlias {
    pub courier: String,
    pub source_header: String,
    pub field: String,
    #[serde(default)]
    pub active: Option<bool>,
}

pub struct ParseInput<'a> {
    pub buffer: &'a [u8],
    pub filename: &'a str,
    pub mime_type: Option<&'a str>,
    pub aliases: &'a [ParseAlias],
    /// Node process zone offset (minutes east of UTC) for JS
    /// local-time date parsing. The adapter passes
    /// `-new Date().getTimezoneOffset()`.
    pub tz_offset_minutes: i32,
}

/// Error type distinguishes "unknown provider" (the TS
/// `FileTypeUnsupportedError`) from parse failures; the adapter
/// falls back to Node for both, so the distinction is for logs.
#[derive(Debug)]
pub enum ParseError {
    Unsupported(String),
    Failed(String),
}

impl std::fmt::Display for ParseError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            ParseError::Unsupported(m) | ParseError::Failed(m) => write!(f, "{m}"),
        }
    }
}

pub fn parse_invoice_file(input: &ParseInput) -> Result<ParsedInvoice, ParseError> {
    let is_xlsx = has_xlsx_extension(input.filename)
        || input
            .mime_type
            .map(|m| m.contains("spreadsheet"))
            .unwrap_or(false);

    let (mut fields, mut raw_rows, blank_line_count) = if is_xlsx {
        let parsed = parse_xlsx(input.buffer).map_err(ParseError::Failed)?;
        (parsed.fields, parsed.rows, 0usize)
    } else {
        let parsed = parse_csv(input.buffer).map_err(ParseError::Failed)?;
        (parsed.fields, parsed.rows, parsed.blank_line_count)
    };

    let detected = detect_provider(&fields, is_xlsx, input.filename);
    let Some(provider) = detected.provider else {
        let headers: Vec<String> = fields
            .iter()
            .map(|f| f.clone().unwrap_or_else(|| "null".to_string()))
            .collect();
        return Err(ParseError::Unsupported(format!(
            "Unable to detect a known courier provider from headers of \"{}\". Headers: {}",
            input.filename,
            serde_json::to_string(&headers).unwrap_or_default()
        )));
    };
    let desc = descriptor(provider);

    // §12 learned/manual mapping (provider-scoped, unambiguous only).
    let overrides = resolve_aliases(provider, input.aliases);
    if !overrides.is_empty() {
        apply_overrides(&mut fields, &mut raw_rows, desc, &overrides);
    }

    let (footer, raw_totals) = if desc.structure_only {
        let footer = collect_footer(&raw_rows, desc);
        let totals = collect_footer_totals(&footer);
        (Some(footer), Some(totals))
    } else {
        (None, None)
    };

    let invoice_no = derive_invoice_no(input.filename, &raw_rows, desc);
    let invoice_date =
        derive_invoice_date(input.filename, &raw_rows, desc, input.tz_offset_minutes);

    let mut parsed = normalize(
        provider,
        &fields,
        &raw_rows,
        footer,
        Some(invoice_no),
        detected.reason,
        blank_line_count,
        invoice_date,
        input.tz_offset_minutes,
    );
    if detected.structure_only {
        parsed.meta.raw_totals = raw_totals;
    }
    Ok(parsed)
}

fn has_xlsx_extension(filename: &str) -> bool {
    // TS: /\.xlsx?$/i — .xls also routes to the xlsx reader (and
    // fails prescan there, as it does in Node).
    let lower = filename.to_ascii_lowercase();
    lower.ends_with(".xlsx") || lower.ends_with(".xls")
}

// ------------------------------------------------------------- detection ---

struct Detected {
    provider: Option<Provider>,
    reason: String,
    structure_only: bool,
}

fn detect_provider(fields: &[Option<String>], is_xlsx: bool, filename: &str) -> Detected {
    let norm = |s: &str| js_trim(s).to_ascii_lowercase();
    // JS: fields may contain undefined (xlsx slot 0) → normFields
    // contains "undefined". Reproduced for exactness; no signature
    // matches it.
    let norm_fields: HashSet<String> = fields
        .iter()
        .map(|f| norm(f.as_deref().unwrap_or("undefined")))
        .collect();

    const SIGNATURES: &[(Provider, &[&str], &str)] = &[
        (
            Provider::Pathao,
            &["Consignment_ID", "Payout", "Invoice type"],
            "pathao: Consignment_ID + Payout + Invoice type (17 cols, no footer)",
        ),
        (
            Provider::Carrybee,
            &["Consignment_id", "merchant_order_id", "Billing_amount"],
            "carrybee: Consignment_id + merchant_order_id + Billing_amount",
        ),
        (
            Provider::Redx,
            &["Parcel Id", "Cash Paid"],
            "redx: Parcel Id + Cash Paid (quoted header row 2; footer-only file)",
        ),
        (
            Provider::Steadfast,
            &["COD Amount", "COD Charge"],
            "steadfast: COD Amount + COD Charge (xlsx, but header signature also matches CSV shape)",
        ),
    ];
    for (provider, headers, note) in SIGNATURES {
        if headers.iter().all(|h| norm_fields.contains(&norm(h))) {
            return Detected {
                provider: Some(*provider),
                reason: note.to_string(),
                structure_only: *provider == Provider::Redx,
            };
        }
    }
    if is_xlsx && norm_fields.contains("cod amount") && norm_fields.contains("cod charge") {
        return Detected {
            provider: Some(Provider::Steadfast),
            reason: "steadfast: COD Amount + COD Charge (xlsx signature)".to_string(),
            structure_only: false,
        };
    }
    let fn_lower = norm(filename);
    let fallback: &[(Provider, &[&str])] = &[
        (Provider::Pathao, &["pathao"]),
        (Provider::Steadfast, &["steadfast", "sfc-"]),
        (Provider::Redx, &["redx"]),
        (Provider::Carrybee, &["carrybee"]),
    ];
    for (provider, needles) in fallback {
        if needles.iter().any(|n| fn_lower.contains(n)) {
            return Detected {
                provider: Some(*provider),
                reason: format!("filename fallback: {}", provider.as_str()),
                structure_only: *provider == Provider::Redx,
            };
        }
    }
    Detected {
        provider: None,
        reason: "unknown provider".to_string(),
        structure_only: false,
    }
}

// ---------------------------------------------------------------- aliases ---

fn resolve_aliases(provider: Provider, aliases: &[ParseAlias]) -> Vec<(String, String)> {
    let mut candidates: HashMap<&str, HashSet<&str>> = HashMap::new();
    let mut order: Vec<&str> = Vec::new();
    for a in aliases {
        if a.courier != provider.as_str() || a.active != Some(true) {
            continue;
        }
        if !candidates.contains_key(a.field.as_str()) {
            order.push(a.field.as_str());
        }
        candidates
            .entry(a.field.as_str())
            .or_default()
            .insert(a.source_header.as_str());
    }
    // Two active columns claiming the same field ⇒ ambiguity ⇒ skip.
    order
        .into_iter()
        .filter_map(|field| {
            let headers = &candidates[field];
            if headers.len() == 1 {
                Some((
                    field.to_string(),
                    headers.iter().next().unwrap().to_string(),
                ))
            } else {
                None
            }
        })
        .collect()
}

fn target_header_for(desc: &ProviderDescriptor, field: &str) -> Option<&'static str> {
    match field {
        "consignmentId" => desc.header_for_kind("consignment"),
        "displayId" | "orderId" => desc.header_for_kind("order"),
        "trackingCode" => desc.header_for_kind("tracking"),
        "collected" => Some(desc.collected_header),
        "net" => desc.net_header,
        "charges" => desc.charges_header,
        "collectable" => desc.collectable_header,
        _ => None,
    }
}

fn apply_overrides(
    fields: &mut Vec<Option<String>>,
    raw_rows: &mut [RawRow],
    desc: &ProviderDescriptor,
    overrides: &[(String, String)],
) {
    for (field, source_header) in overrides {
        let Some(target) = target_header_for(desc, field) else {
            continue;
        };
        if source_header.is_empty() || source_header == target {
            continue;
        }
        if !fields
            .iter()
            .any(|f| f.as_deref() == Some(source_header.as_str()))
        {
            continue;
        }
        if fields.iter().any(|f| f.as_deref() == Some(target)) {
            continue; // file already carries the canonical column
        }
        for row in raw_rows.iter_mut() {
            if let Some(value) = row.get(source_header).map(|v| v.to_string()) {
                row.set(target.to_string(), value);
            }
        }
        fields.push(Some(target.to_string()));
    }
}

// ----------------------------------------------------------------- footer ---

fn collect_footer(raw_rows: &[RawRow], desc: &ProviderDescriptor) -> Vec<(String, String)> {
    let mut out: Vec<(String, String)> = Vec::new();
    for row in raw_rows {
        if let Some(first) = row.first_cell() {
            if desc.footer_detect(first) {
                let key = js_trim(first).to_ascii_lowercase();
                let json = serde_json::to_string(&ordered_map(&row.pairs)).unwrap_or_default();
                if let Some(slot) = out.iter_mut().find(|(k, _)| *k == key) {
                    slot.1 = json;
                } else {
                    out.push((key, json));
                }
            }
        }
    }
    out
}

fn collect_footer_totals(footer: &[(String, String)]) -> BTreeMap<String, JsNum> {
    let mut totals: BTreeMap<String, JsNum> = BTreeMap::new();
    for (_, json) in footer {
        if let Ok(row) = serde_json::from_str::<serde_json::Map<String, serde_json::Value>>(json) {
            for (k, v) in row {
                if let Some(s) = v.as_str() {
                    let num = parse_money(Some(s));
                    if num.is_finite() && num != 0.0 {
                        let entry = totals.entry(k.to_ascii_lowercase()).or_insert(JsNum(0.0));
                        entry.0 += num;
                    }
                }
            }
        }
    }
    totals
}

// -------------------------------------------------------------- derivation ---

fn derive_invoice_no(filename: &str, raw_rows: &[RawRow], desc: &ProviderDescriptor) -> String {
    if let Some(header) = desc
        .columns
        .iter()
        .find(|c| c.kind == "invoice_no")
        .map(|c| c.header)
    {
        let mut values: Vec<String> = Vec::new();
        for row in raw_rows {
            if let Some(v) = row.get(header) {
                let trimmed = js_trim(v);
                if !trimmed.is_empty() && !values.iter().any(|x| x == trimmed) {
                    values.push(trimmed.to_string());
                }
            }
        }
        if values.len() == 1 {
            return values.into_iter().next().unwrap();
        }
    }
    // Filename stem: TS filename.replace(/\.[^.]+$/, '')
    match filename.rfind('.') {
        Some(i) if i + 1 < filename.len() && !filename[i + 1..].contains('.') => {
            filename[..i].to_string()
        }
        _ => filename.to_string(),
    }
}

fn derive_invoice_date(
    filename: &str,
    raw_rows: &[RawRow],
    desc: &ProviderDescriptor,
    tz_offset_minutes: i32,
) -> Option<i64> {
    if let Some(date) = filename_date(filename) {
        return Some(date);
    }
    let date_header = desc
        .columns
        .iter()
        .find(|c| c.kind == "date" && c.field == "invoicedDate")
        .or_else(|| desc.columns.iter().find(|c| c.kind == "date"))
        .map(|c| c.header);
    if let (Some(header), Some(first)) = (date_header, raw_rows.first()) {
        return parse_date(first.get(header), tz_offset_minutes);
    }
    None
}

/// First `YYYY-MM-DD` in the filename, as JS `new Date('YYYY-MM-DD')`
/// (UTC midnight); invalid components fall through like JS Invalid.
fn filename_date(filename: &str) -> Option<i64> {
    let bytes = filename.as_bytes();
    if bytes.len() < 10 {
        return None;
    }
    for i in 0..=bytes.len() - 10 {
        let w = &filename[i..i + 10];
        let b = w.as_bytes();
        if b[4] == b'-'
            && b[7] == b'-'
            && b.iter()
                .enumerate()
                .all(|(j, c)| j == 4 || j == 7 || c.is_ascii_digit())
        {
            return crate::helpers::epoch_ms(
                w[0..4].parse().ok()?,
                w[5..7].parse().ok()?,
                w[8..10].parse().ok()?,
                0,
                0,
                0,
                0,
                0,
            );
        }
    }
    None
}

// -------------------------------------------------------------- normalizer ---

#[allow(clippy::too_many_arguments)]
fn normalize(
    provider: Provider,
    fields: &[Option<String>],
    rows: &[RawRow],
    footer: Option<Vec<(String, String)>>,
    invoice_no: Option<String>,
    reason: String,
    blank_line_count: usize,
    invoice_date: Option<i64>,
    tz_offset_minutes: i32,
) -> ParsedInvoice {
    let desc = descriptor(provider);
    let parsed_rows: Vec<ParsedRow> = rows
        .iter()
        .enumerate()
        .map(|(idx, raw)| normalize_row(provider, desc, raw, idx + 1, fields, tz_offset_minutes))
        .collect();
    let proven = provider != Provider::Redx
        && parsed_rows
            .iter()
            .filter(|r| r.row_class == "DATA")
            .all(|r| r.anomaly.proven);
    ParsedInvoice {
        meta: ParsedMeta {
            provider: provider.as_str().to_string(),
            format: "invoice".to_string(),
            invoice_no,
            // TS: extraMeta.invoiceDate spreads over the footer date,
            // even when undefined — derived date is the only source.
            invoice_date: invoice_date.map(iso_from_epoch_ms),
            row_count: parsed_rows.len(),
            raw_totals: None,
            footer: footer.map(|f| ordered_map(&f)),
            raw_headers: fields.to_vec(),
            is_structure_only: desc.structure_only,
            proven,
            reason: Some(reason),
            blank_line_count: Some(blank_line_count),
        },
        rows: parsed_rows,
    }
}

fn money(raw: &RawRow, header: Option<&str>) -> f64 {
    parse_money(header.and_then(|h| raw.get(h)))
}

fn text_only(raw: &RawRow, header: Option<&str>) -> Option<String> {
    let v = raw.get(header?)?;
    if v.is_empty() {
        None
    } else {
        Some(v.to_string())
    }
}

fn normalize_row(
    provider: Provider,
    desc: &ProviderDescriptor,
    raw: &RawRow,
    row_number: usize,
    fields: &[Option<String>],
    tz_offset_minutes: i32,
) -> ParsedRow {
    let first_cell = raw.first_cell();
    let row_class =
        if desc.structure_only || first_cell.map(|v| desc.footer_detect(v)).unwrap_or(false) {
            "FOOTER"
        } else if !raw.has_any_value() {
            "UNKNOWN"
        } else {
            "DATA"
        };

    let mut kind = if row_class == "FOOTER" {
        "FOOTER".to_string()
    } else {
        resolve_row_kind(raw.get(desc.kind_header), desc.kind_map)
    };

    let identifier = |name: &str, kind: &str| -> Option<String> {
        if desc.identifier_order.contains(&name) {
            text_only(raw, desc.header_for_kind(kind))
        } else {
            None
        }
    };
    let consignment_id = identifier("consignmentId", "consignment");
    let display_id = identifier("displayId", "order");
    let tracking_code = identifier("trackingCode", "tracking");

    let is_data = row_class == "DATA";
    let collected = if is_data {
        money(raw, Some(desc.collected_header))
    } else {
        0.0
    };
    let collectable = if is_data && desc.collectable_header.is_some() {
        Some(money(raw, desc.collectable_header))
    } else {
        None
    };
    let declared_charges = if is_data {
        resolve_charges(desc, raw)
    } else {
        0.0
    };
    let declared_net = if is_data {
        resolve_net(desc, raw, collected, declared_charges)
    } else {
        0.0
    };

    if provider == Provider::Carrybee && collected == 0.0 {
        kind = "BILLING_ONLY".to_string();
    }

    let component_sum: f64 = desc
        .charge_components
        .iter()
        .map(|c| c.sign as f64 * money(raw, Some(c.header)))
        .sum();
    let arithmetic_delta = if desc.charges_header.is_some() && is_data {
        component_sum - declared_charges
    } else {
        0.0
    };
    let arithmetic_ok = if arithmetic_delta.is_finite() {
        arithmetic_delta.abs() <= ARITHMETIC_TOLERANCE
    } else {
        !is_data
    };
    let residual = if declared_net.is_finite() {
        collected - declared_charges - declared_net
    } else {
        0.0
    };
    let proven = if is_data {
        number_proven(provider, desc, collected, declared_net, declared_charges)
    } else {
        true
    };

    // declared = verbatim values for every header; the xlsx sparse
    // slot 0 becomes key "undefined" in JS — reproduced.
    let declared_pairs: Vec<(String, String)> = fields
        .iter()
        .map(|h| {
            let key = h.clone().unwrap_or_else(|| "undefined".to_string());
            let value = raw.get(&key).unwrap_or("").to_string();
            (key, value)
        })
        .collect();

    ParsedRow {
        row_number,
        row_class: row_class.to_string(),
        row_kind: if row_class == "FOOTER" {
            "FOOTER".to_string()
        } else {
            kind
        },
        consignment_id,
        display_id,
        tracking_code,
        recipient_name: repair_double_encoding(
            text_only(raw, desc.header_for_kind("recipient_name")).as_deref(),
        ),
        recipient_phone: text_only(raw, desc.header_for_kind("recipient_phone")),
        collected: JsNum(collected),
        collectable: collectable.map(JsNum),
        charges: JsNum(declared_charges),
        net: JsNum(if declared_net.is_finite() {
            declared_net
        } else {
            0.0
        }),
        effective_collected: JsNum(collected),
        effective_charges: JsNum(declared_charges),
        effective_net: JsNum(if declared_net.is_finite() {
            declared_net
        } else {
            0.0
        }),
        charge_components: desc
            .charge_components
            .iter()
            .map(|c| ChargeComponent {
                key: c.field.to_string(),
                sign: c.sign,
                value: JsNum(money(raw, Some(c.header))),
            })
            .collect(),
        delivery_status: text_only(raw, desc.header_for_kind("delivery_status")),
        payout_method: text_only(raw, desc.header_for_kind("payout_method")),
        payment_status: text_only(raw, desc.header_for_kind("payment_status")),
        invoice_date: parse_date(
            text_only(raw, desc.header_for_kind("date")).as_deref(),
            tz_offset_minutes,
        )
        .map(iso_from_epoch_ms),
        declared: ordered_map(&declared_pairs),
        raw: ordered_map(&raw.pairs),
        net_rule: desc.net_rule.as_str().to_string(),
        anomaly: ParsedRowAnomaly {
            residual: JsNum(residual),
            arithmetic_ok,
            arithmetic_delta: JsNum(arithmetic_delta),
            proven,
        },
    }
}

fn resolve_charges(desc: &ProviderDescriptor, raw: &RawRow) -> f64 {
    if let Some(header) = desc.charges_header {
        return money(raw, Some(header));
    }
    desc.charge_components
        .iter()
        .map(|c| c.sign as f64 * money(raw, Some(c.header)))
        .sum()
}

/// NaN = unproven branch (fail-closed), exactly as TS.
fn resolve_net(desc: &ProviderDescriptor, raw: &RawRow, collected: f64, charges: f64) -> f64 {
    match desc.net_rule {
        NetRule::DeclaredPayout => match desc.net_header {
            Some(header) => money(raw, Some(header)),
            None => f64::NAN,
        },
        NetRule::CollectedMinusCharges => collected - charges,
        NetRule::BillingWhenNoCollection => {
            let billing = money(raw, desc.billing_header);
            if collected > 0.0 {
                f64::NAN
            } else if collected == 0.0 {
                -billing
            } else {
                f64::NAN
            }
        }
        NetRule::None => f64::NAN,
    }
}

fn number_proven(
    provider: Provider,
    desc: &ProviderDescriptor,
    collected: f64,
    net: f64,
    charges: f64,
) -> bool {
    if provider == Provider::Redx || desc.net_rule == NetRule::None {
        return false;
    }
    if desc.net_rule == NetRule::BillingWhenNoCollection && collected > 0.0 {
        return false;
    }
    if !net.is_finite() || !charges.is_finite() {
        return false;
    }
    (collected - charges - net).abs() <= RESIDUAL_TOLERANCE
}

fn resolve_row_kind(raw: Option<&str>, kind_map: &[(&str, &str)]) -> String {
    let Some(v) = raw else {
        return "UNKNOWN".to_string();
    };
    let key = js_trim(v).to_ascii_lowercase();
    kind_map
        .iter()
        .find(|(k, _)| *k == key)
        .map(|(_, v)| v.to_string())
        .unwrap_or_else(|| "UNKNOWN".to_string())
}
