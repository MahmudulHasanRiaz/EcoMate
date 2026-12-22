//! Pure validation/logic for wave24 orders_extra writes.
//! Node evidence: orders.service.ts + order-transitions.ts (main).

use ecomate_core::error::HttpError;
use rust_decimal::Decimal;
use serde_json::{Value, json};
use std::collections::HashMap;
use std::str::FromStr;

pub const ITEM_BLOCKED: [&str; 6] = [
    "Shipping",
    "Delivered",
    "Partial",
    "Return Pending",
    "Returned",
    "Damaged",
];
pub const CUSTOMIZATION_BLOCKED: [&str; 9] = [
    "Shipping",
    "Delivered",
    "Partial",
    "Return Pending",
    "Returned",
    "Damaged",
    "Packed",
    "Packing Hold",
    "Cancelled",
];

pub fn seam(what: &str) -> HttpError {
    HttpError::new(
        501,
        format!("{what} seam is not wired in Rust (conditional 501; no partial write)"),
    )
}

pub fn now_iso() -> String {
    time::OffsetDateTime::now_utc()
        .format(&time::format_description::well_known::Rfc3339)
        .unwrap_or_default()
}

pub fn is_automated(actor: Option<&str>) -> bool {
    match actor {
        None => true,
        Some(a) => a.is_empty() || matches!(a, "system" | "reconcile" | "webhook" | "auto"),
    }
}

pub fn should_auto_assign(actor: Option<&str>, assigned: Option<&str>) -> bool {
    !is_automated(actor) && assigned.map(|s| s.is_empty()).unwrap_or(true)
}

/// Exact Decimal from a JSON number's text (never f64 arithmetic).
pub fn dec(v: &Value) -> Option<Decimal> {
    match v {
        Value::Number(n) => Decimal::from_str(&n.to_string()).ok(),
        Value::String(s) => Decimal::from_str(s.trim()).ok(),
        _ => None,
    }
}

pub fn money2(d: Decimal) -> String {
    d.round_dp_with_strategy(2, rust_decimal::RoundingStrategy::MidpointAwayFromZero)
        .to_string()
}

pub fn dec_number(d: Decimal) -> Value {
    serde_json::from_str::<Value>(&d.normalize().to_string()).unwrap_or_else(|_| json!(0))
}

pub fn req_obj(body: &Value) -> Result<&serde_json::Map<String, Value>, HttpError> {
    body.as_object()
        .ok_or_else(|| HttpError::bad_request("Request body must be an object"))
}

fn present<'a>(o: &'a serde_json::Map<String, Value>, k: &str) -> Option<&'a Value> {
    o.get(k).filter(|v| !v.is_null())
}

pub fn opt_string(
    o: &serde_json::Map<String, Value>,
    k: &str,
) -> Result<Option<String>, HttpError> {
    match present(o, k) {
        None => Ok(None),
        Some(Value::String(s)) => Ok(Some(s.clone())),
        Some(_) => Err(HttpError::bad_request(format!("{k} must be a string"))),
    }
}

pub fn opt_bool(o: &serde_json::Map<String, Value>, k: &str) -> Result<Option<bool>, HttpError> {
    match present(o, k) {
        None => Ok(None),
        Some(Value::Bool(b)) => Ok(Some(*b)),
        Some(_) => Err(HttpError::bad_request(format!(
            "{k} must be a boolean value"
        ))),
    }
}

pub fn opt_dec(
    o: &serde_json::Map<String, Value>,
    k: &str,
    max_dp: Option<u32>,
    min_zero: bool,
) -> Result<Option<Decimal>, HttpError> {
    match present(o, k) {
        None => Ok(None),
        Some(v) => {
            let d =
                dec(v).ok_or_else(|| HttpError::bad_request(format!("{k} must be a number")))?;
            if let Some(dp) = max_dp
                && d.scale() > dp
            {
                return Err(HttpError::bad_request(format!(
                    "{k} must be a number with up to {dp} decimal places"
                )));
            }
            if min_zero && d < Decimal::ZERO {
                return Err(HttpError::bad_request(format!(
                    "{k} must not be less than 0"
                )));
            }
            Ok(Some(d))
        }
    }
}

pub fn opt_enum(
    o: &serde_json::Map<String, Value>,
    k: &str,
    allowed: &[&str],
) -> Result<Option<String>, HttpError> {
    match opt_string(o, k)? {
        None => Ok(None),
        Some(s) if allowed.contains(&s.as_str()) => Ok(Some(s)),
        Some(_) => Err(HttpError::bad_request(format!(
            "{k} must be one of the following values: {}",
            allowed.join(", ")
        ))),
    }
}

pub fn opt_object(o: &serde_json::Map<String, Value>, k: &str) -> Result<Option<Value>, HttpError> {
    match present(o, k) {
        None => Ok(None),
        Some(v @ Value::Object(_)) => Ok(Some(v.clone())),
        Some(_) => Err(HttpError::bad_request(format!("{k} must be an object"))),
    }
}

/// assertValidManualItem (Node orders.service.ts), exact messages.
pub fn validate_manual_item(item: &Value) -> Result<(), HttpError> {
    let o = item.as_object().cloned().unwrap_or_default();
    let name = o
        .get("manualName")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim()
        .to_string();
    if name.is_empty() {
        return Err(HttpError::bad_request("A manual item needs a name."));
    }
    let has_ref = ["productId", "variantId", "comboId"]
        .iter()
        .any(|k| present(&o, k).is_some());
    if has_ref {
        return Err(HttpError::bad_request(
            "A manual item cannot also reference a product, variant, or combo.",
        ));
    }
    if present(&o, "customization").is_some() {
        return Err(HttpError::bad_request(
            "Manual items do not support customization.",
        ));
    }
    let qty_ok = o
        .get("quantity")
        .and_then(Value::as_i64)
        .map(|q| q > 0)
        .unwrap_or(false);
    if !qty_ok {
        return Err(HttpError::bad_request(
            "A manual item quantity must be a positive integer.",
        ));
    }
    let price = o.get("price").and_then(dec);
    if price.map(|p| p < Decimal::ZERO).unwrap_or(true) {
        return Err(HttpError::bad_request(
            "A manual item price cannot be negative.",
        ));
    }
    if let Some(cost) = present(&o, "cost")
        && dec(cost).map(|c| c < Decimal::ZERO).unwrap_or(true)
    {
        return Err(HttpError::bad_request(
            "A manual item cost cannot be negative.",
        ));
    }
    Ok(())
}

pub fn is_manual(item: &Value) -> bool {
    item.get("isManual").and_then(Value::as_bool) == Some(true)
}

/// validateStaffPartialItems (Node), exact messages. Returns
/// (productId, variantId, quantity) lines in request order.
pub fn validate_staff_partial(
    items: &Value,
    ordered: &HashMap<String, i64>,
) -> Result<Vec<(String, Option<String>, i64)>, HttpError> {
    let arr = match items.as_array() {
        Some(a) if !a.is_empty() => a,
        _ => {
            return Err(HttpError::bad_request(
                "Select at least one product to return.",
            ));
        }
    };
    let mut seen: Vec<String> = Vec::new();
    let mut out = Vec::new();
    for (i, it) in arr.iter().enumerate() {
        let pid = it
            .get("productId")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty());
        let pid = match pid {
            Some(p) => p.to_string(),
            None => {
                return Err(HttpError::bad_request(format!(
                    "Return items[{i}].productId is required"
                )));
            }
        };
        let qty = it.get("quantity").and_then(Value::as_i64);
        let qty = match qty {
            Some(q) if q > 0 => q,
            _ => {
                return Err(HttpError::bad_request(format!(
                    "Return items[{i}].quantity must be a positive integer"
                )));
            }
        };
        let vid = it
            .get("variantId")
            .and_then(Value::as_str)
            .map(|s| s.to_string());
        let key = format!("{}::{}", pid, vid.clone().unwrap_or_default());
        if seen.contains(&key) {
            return Err(HttpError::bad_request(format!(
                "Duplicate return line: {pid}"
            )));
        }
        seen.push(key.clone());
        let ord = match ordered.get(&key) {
            Some(o) => *o,
            None => {
                return Err(HttpError::bad_request(
                    "A returning item is not part of the original order.",
                ));
            }
        };
        if qty > ord {
            return Err(HttpError::bad_request(format!(
                "Returning quantity ({qty}) exceeds the ordered quantity ({ord})."
            )));
        }
        out.push((pid, vid, qty));
    }
    Ok(out)
}

/// Conservative hasCustomization: non-empty object/array snapshot.
pub fn has_customization(v: Option<&Value>) -> bool {
    match v {
        Some(Value::Object(m)) => !m.is_empty(),
        Some(Value::Array(a)) => !a.is_empty(),
        _ => false,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn manual_item_messages() {
        assert!(validate_manual_item(&json!({"isManual":true})).is_err());
        assert!(validate_manual_item(&json!({"manualName":"x","quantity":1,"price":10})).is_ok());
        let e = validate_manual_item(
            &json!({"manualName":"x","quantity":1,"price":10,"productId":"p"}),
        );
        assert!(
            matches!(e, Err(ref err) if err.message.as_str().is_some_and(|m| m.contains("cannot also reference")))
        );
    }

    #[test]
    fn staff_partial_messages() {
        let mut ordered = HashMap::new();
        ordered.insert("p1::".to_string(), 2i64);
        assert!(validate_staff_partial(&json!([]), &ordered).is_err());
        assert!(
            validate_staff_partial(&json!([{"productId":"p1","quantity":3}]), &ordered).is_err()
        );
        assert!(
            validate_staff_partial(&json!([{"productId":"p1","quantity":2}]), &ordered).is_ok()
        );
    }
}
