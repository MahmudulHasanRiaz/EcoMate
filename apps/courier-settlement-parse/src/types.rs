//! Wire types mirroring `parsing/types.ts` (`ParsedInvoice`).
//!
//! Two representation choices, both reversed by the TS adapter:
//! - Money is `f64`, exactly like the JS parser (declared values are
//!   float arithmetic there; a Decimal port would change residual /
//!   proven edge behaviour). Non-finite values (NaN from garbage
//!   cells, Infinity) cannot cross JSON, so they serialize as
//!   `{"$num":"NaN"|"Infinity"|"-Infinity"}` and the adapter revives
//!   them — garbage must stay NaN, never silently become null/0.
//! - Dates serialize as ISO strings (`Date.toISOString()` shape);
//!   the adapter revives them into `Date` objects.
//! - `rawHeaders` may contain a leading `null`: the Node xlsx reader
//!   builds `fields[colNumber]` with 1-based columns, so slot 0 is
//!   `undefined` in JS. We reproduce the slot (as null over JSON)
//!   rather than "fixing" it — header length feeds the MAX_COLUMNS
//!   check downstream.

use serde::ser::{SerializeMap, Serializer};
use serde::Serialize;
use std::collections::BTreeMap;

/// Ordered string map for `raw` / `declared` / `footer` (source
/// column order, like the JS objects).
pub type OrderedMap = serde_json::Map<String, serde_json::Value>;

pub fn ordered_map(pairs: &[(String, String)]) -> OrderedMap {
    let mut map = OrderedMap::new();
    for (k, v) in pairs {
        map.insert(k.clone(), serde_json::Value::String(v.clone()));
    }
    map
}

/// f64 that survives JSON with its non-finite values intact.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct JsNum(pub f64);

impl Serialize for JsNum {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        if self.0.is_finite() {
            serializer.serialize_f64(self.0)
        } else {
            let tag = if self.0.is_nan() {
                "NaN"
            } else if self.0 > 0.0 {
                "Infinity"
            } else {
                "-Infinity"
            };
            let mut map = serializer.serialize_map(Some(1))?;
            map.serialize_entry("$num", tag)?;
            map.end()
        }
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ChargeComponent {
    pub key: String,
    pub sign: i32,
    pub value: JsNum,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ParsedRowAnomaly {
    pub residual: JsNum,
    pub arithmetic_ok: bool,
    pub arithmetic_delta: JsNum,
    pub proven: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ParsedRow {
    pub row_number: usize,
    pub row_class: String,
    pub row_kind: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub consignment_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub display_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tracking_code: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub recipient_name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub recipient_phone: Option<String>,
    pub collected: JsNum,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub collectable: Option<JsNum>,
    pub charges: JsNum,
    pub net: JsNum,
    pub effective_collected: JsNum,
    pub effective_charges: JsNum,
    pub effective_net: JsNum,
    pub charge_components: Vec<ChargeComponent>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub delivery_status: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub payout_method: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub payment_status: Option<String>,
    /// ISO string; adapter revives to `Date`.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub invoice_date: Option<String>,
    pub declared: OrderedMap,
    pub raw: OrderedMap,
    pub net_rule: String,
    pub anomaly: ParsedRowAnomaly,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ParsedMeta {
    pub provider: String,
    pub format: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub invoice_no: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub invoice_date: Option<String>,
    pub row_count: usize,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub raw_totals: Option<BTreeMap<String, JsNum>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub footer: Option<OrderedMap>,
    /// `None` entries reproduce the JS sparse-array slot (see module docs).
    pub raw_headers: Vec<Option<String>>,
    pub is_structure_only: bool,
    pub proven: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub blank_line_count: Option<usize>,
}

#[derive(Debug, Clone, Serialize)]
pub struct ParsedInvoice {
    pub meta: ParsedMeta,
    pub rows: Vec<ParsedRow>,
}

/// One raw source row: header → verbatim cell text, insertion-ordered,
/// duplicate headers overwrite in place (JS object semantics).
#[derive(Debug, Clone, Default)]
pub struct RawRow {
    pub pairs: Vec<(String, String)>,
}

impl RawRow {
    pub fn get(&self, header: &str) -> Option<&str> {
        self.pairs
            .iter()
            .find(|(k, _)| k == header)
            .map(|(_, v)| v.as_str())
    }

    pub fn set(&mut self, header: String, value: String) {
        if let Some(slot) = self.pairs.iter_mut().find(|(k, _)| *k == header) {
            slot.1 = value;
        } else {
            self.pairs.push((header, value));
        }
    }

    pub fn first_cell(&self) -> Option<&str> {
        self.pairs.first().map(|(_, v)| v.as_str())
    }

    pub fn has_any_value(&self) -> bool {
        self.pairs
            .iter()
            .any(|(_, v)| !crate::helpers::js_trim(v).is_empty())
    }
}
