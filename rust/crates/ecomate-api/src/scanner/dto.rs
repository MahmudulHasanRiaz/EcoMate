//! DTOs + error (Node scanner).
use axum::{
    Json,
    http::StatusCode,
    response::{IntoResponse, Response},
};
use ecomate_core::error::HttpError;
use ecomate_db::DbError;
use serde_json::Value;

#[derive(Debug)]
pub struct ApiError(pub HttpError);
impl From<DbError> for ApiError {
    fn from(_: DbError) -> Self {
        Self(HttpError::internal())
    }
}
#[allow(dead_code)]
impl ApiError {
    pub fn bad(m: impl Into<String>) -> Self {
        Self(HttpError::bad_request(m))
    }
    pub fn not_found(m: impl Into<String>) -> Self {
        Self(HttpError::not_found(m))
    }
    pub fn conflict(m: impl Into<String>) -> Self {
        Self(HttpError::conflict(m))
    }
    pub fn unauthorized(m: impl Into<String>) -> Self {
        Self(HttpError::unauthorized(m))
    }
    pub fn forbidden(m: impl Into<String>) -> Self {
        Self(HttpError::forbidden(m))
    }
    pub fn not_implemented(m: impl Into<String>) -> Self {
        Self(HttpError::new(501, m))
    }
}
impl IntoResponse for ApiError {
    fn into_response(self) -> Response {
        let status =
            StatusCode::from_u16(self.0.status).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR);
        let ts = time::OffsetDateTime::now_utc()
            .format(&time::format_description::well_known::Rfc3339)
            .unwrap_or_else(|_| "1970-01-01T00:00:00Z".into());
        (status, Json(self.0.body("/", &ts))).into_response()
    }
}
pub type HandlerResult = Result<Json<Value>, ApiError>;

use serde_json::json;

/// Node scanner.module.ts provider order + purpose descriptors.
pub const PURPOSES: [(&str, &str, &str); 5] = [
    (
        "DISPATCH_HANDED_OVER",
        "Dispatch → Handed Over",
        "Mark a dispatch as handed over to the courier. Runs the existing Handed Over side effects (order advance + idempotent stock deduction).",
    ),
    (
        "DISPATCH_RETURN",
        "Dispatch → Return",
        "Finalize a returned dispatch. Full returns close the original order; Partial returns close the RTN and restore exactly the returned quantities to stock.",
    ),
    (
        "ORDER_STATUS",
        "Order → Status Update",
        "Scan one or more orders, then apply a status change. Every transition is validated against the same order state machine the admin UI uses — no scanner bypass.",
    ),
    (
        "STICKER_PRINT",
        "Sticker Print",
        "Resolve an order and open its sticker label for printing. Uses the existing print page — no separate print pipeline.",
    ),
    (
        "RETURN_RECEIVE",
        "Return / Exchange Receive",
        "Receive a returned parcel against its linked return. Resolves an order barcode to linked returns/exchanges without ever marking the order itself.",
    ),
];

pub fn is_purpose(v: &str) -> bool {
    PURPOSES.iter().any(|p| p.0 == v)
}

/// Node normalizeScanIdentifier: URL extraction, uppercase,
/// whitespace collapse (scanner-resolver.ts).
pub fn normalize_identifier(raw: &str) -> String {
    let extracted = extract_identifier(raw);
    let upper = extracted.to_uppercase();
    upper.split_whitespace().collect::<Vec<_>>().join(" ")
}

fn extract_identifier(raw: &str) -> String {
    let trimmed = raw.trim();
    let lower = trimmed.to_lowercase();
    if lower.starts_with("http://") || lower.starts_with("https://") {
        if let Some(qpos) = trimmed.find('?') {
            let query = &trimmed[qpos + 1..];
            for key in ["id", "displayId", "orderId", "order"] {
                for pair in query.split('&') {
                    if let Some((k, v)) = pair.split_once('=')
                        && k == key
                        && !v.trim().is_empty()
                    {
                        return percent_decode(v).trim().to_string();
                    }
                }
            }
        }
        let path = trimmed.split(['?', '#']).next().unwrap_or(trimmed);
        if let Some(last) = path.split('/').rfind(|s| !s.is_empty())
            && !last.eq_ignore_ascii_case("orders")
            && !last.contains("://")
        {
            return percent_decode(last);
        }
    }
    trimmed.to_string()
}

pub fn percent_decode(v: &str) -> String {
    let bytes = v.as_bytes();
    let mut out: Vec<u8> = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%'
            && i + 2 < bytes.len()
            && let Ok(hex) = std::str::from_utf8(&bytes[i + 1..i + 3])
            && let Ok(b) = u8::from_str_radix(hex, 16)
        {
            out.push(b);
            i += 3;
        } else {
            out.push(bytes[i]);
            i += 1;
        }
    }
    String::from_utf8_lossy(&out).into_owned()
}

/// /^(ORD|RTN|EX)-\d{6}-\d{4}$/ on the normalized identifier.
pub fn is_order_number(id: &str) -> bool {
    let parts: Vec<&str> = id.split('-').collect();
    parts.len() == 3
        && matches!(parts[0], "ORD" | "RTN" | "EX")
        && parts[1].len() == 6
        && parts[1].bytes().all(|b| b.is_ascii_digit())
        && parts[2].len() == 4
        && parts[2].bytes().all(|b| b.is_ascii_digit())
}

pub fn alnum_core(id: &str) -> String {
    id.chars().filter(|c| c.is_ascii_alphanumeric()).collect()
}

fn num(v: Option<&Value>) -> f64 {
    match v {
        Some(Value::Number(n)) => n.as_f64().unwrap_or(0.0),
        Some(Value::String(s)) => s.parse().unwrap_or(0.0),
        _ => 0.0,
    }
}

fn resolve_image(v: Option<&Value>) -> Option<String> {
    match v {
        Some(Value::String(s)) if !s.trim().is_empty() => Some(s.trim().to_string()),
        Some(Value::Object(o)) => ["url", "path"]
            .iter()
            .filter_map(|k| o.get(*k).and_then(|x| x.as_str()))
            .find(|s| !s.trim().is_empty())
            .map(|s| s.trim().to_string()),
        _ => None,
    }
}

fn first_image(v: Option<&Value>) -> Option<String> {
    v.and_then(|x| x.as_array())
        .and_then(|a| a.iter().find_map(|e| resolve_image(Some(e))))
}

/// Node orderItemPreview over the repo item json shape.
pub fn item_preview(it: &Value) -> Value {
    let variant = it.get("variant").filter(|v| !v.is_null());
    let product = it.get("product").filter(|v| !v.is_null()).or_else(|| {
        variant
            .and_then(|v| v.get("product"))
            .filter(|v| !v.is_null())
    });
    let image = variant
        .and_then(|v| resolve_image(v.get("image")))
        .or_else(|| variant.and_then(|v| first_image(v.get("images"))))
        .or_else(|| product.and_then(|p| first_image(p.get("images"))));
    let label_parts: Vec<String> = variant
        .and_then(|v| v.get("attributeValues"))
        .and_then(|a| a.as_array())
        .map(|avs| {
            avs.iter()
                .filter_map(|av| {
                    let attr = av.get("attribute").and_then(|x| x.as_str());
                    let value = av.get("value").and_then(|x| x.as_str());
                    match (attr, value) {
                        (Some(a), Some(v)) => Some(format!("{a}: {v}")),
                        (None, Some(v)) => Some(v.to_string()),
                        _ => None,
                    }
                })
                .collect()
        })
        .unwrap_or_default();
    let quantity = num(it.get("quantity"));
    let mut o = serde_json::Map::new();
    o.insert(
        "productId".into(),
        it.get("productId")
            .cloned()
            .filter(|v| !v.is_null())
            .or_else(|| variant.and_then(|v| v.get("productId")).cloned())
            .or_else(|| product.and_then(|p| p.get("id")).cloned())
            .unwrap_or(Value::Null),
    );
    o.insert(
        "variantId".into(),
        it.get("variantId")
            .cloned()
            .filter(|v| !v.is_null())
            .or_else(|| variant.and_then(|v| v.get("id")).cloned())
            .unwrap_or(Value::Null),
    );
    o.insert(
        "name".into(),
        json!(
            product
                .and_then(|p| p.get("name"))
                .and_then(|v| v.as_str())
                .unwrap_or("Unknown product")
        ),
    );
    if !label_parts.is_empty() {
        o.insert("variantLabel".into(), json!(label_parts.join(", ")));
    }
    o.insert(
        "sku".into(),
        variant
            .and_then(|v| v.get("sku"))
            .cloned()
            .filter(|v| !v.is_null())
            .or_else(|| product.and_then(|p| p.get("sku")).cloned())
            .unwrap_or(Value::Null),
    );
    o.insert("image".into(), json!(image));
    o.insert("quantity".into(), json!(quantity));
    o.insert("maxQuantity".into(), json!(quantity));
    if let Some(price) = it.get("price").filter(|v| !v.is_null()) {
        o.insert("price".into(), json!(num(Some(price))));
    }
    Value::Object(o)
}

fn item_previews(order: &Value) -> Vec<Value> {
    order
        .get("items")
        .and_then(|v| v.as_array())
        .map(|a| a.iter().take(50).map(item_preview).collect())
        .unwrap_or_default()
}

fn order_facts(o: Option<&Value>) -> (String, String, f64, f64) {
    let get = |k: &str| {
        o.and_then(|x| x.get(k))
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string()
    };
    let full = format!("{} {}", get("customerFirstName"), get("customerLastName"))
        .trim()
        .to_string();
    let name = if !full.is_empty() {
        full
    } else if !get("guestName").is_empty() {
        get("guestName")
    } else {
        "Guest".into()
    };
    let phone = if !get("customerPhone").is_empty() {
        get("customerPhone")
    } else {
        get("guestPhone")
    };
    let item_count = o
        .and_then(|x| x.get("items"))
        .and_then(|v| v.as_array())
        .map(|a| a.iter().map(|i| num(i.get("quantity"))).sum())
        .unwrap_or(0.0);
    let total = num(o.and_then(|x| x.get("total")));
    (name, phone, item_count, total)
}

/// Node toDispatchPreview.
pub fn dispatch_preview(d: &Value) -> Value {
    let order = d.get("order").filter(|v| !v.is_null());
    let (name, phone, count, total) = order_facts(order);
    let mut o = serde_json::Map::new();
    o.insert("id".into(), d.get("id").cloned().unwrap_or(Value::Null));
    o.insert(
        "courier".into(),
        d.get("courier").cloned().unwrap_or(Value::Null),
    );
    o.insert(
        "consignmentId".into(),
        d.get("consignmentId").cloned().unwrap_or(Value::Null),
    );
    o.insert(
        "trackingCode".into(),
        d.get("trackingCode").cloned().unwrap_or(Value::Null),
    );
    o.insert(
        "status".into(),
        d.get("status").cloned().unwrap_or(Value::Null),
    );
    o.insert(
        "orderId".into(),
        d.get("orderId").cloned().unwrap_or(Value::Null),
    );
    o.insert(
        "orderDisplayId".into(),
        json!(
            order
                .and_then(|x| x.get("displayId"))
                .and_then(|v| v.as_str())
                .unwrap_or("")
        ),
    );
    o.insert(
        "orderStatus".into(),
        json!(
            order
                .and_then(|x| x.get("status"))
                .and_then(|s| s.get("name"))
                .and_then(|v| v.as_str())
                .unwrap_or("")
        ),
    );
    o.insert(
        "orderKind".into(),
        json!(
            order
                .and_then(|x| x.get("kind"))
                .and_then(|v| v.as_str())
                .unwrap_or("SALE")
        ),
    );
    o.insert("customerName".into(), json!(name));
    o.insert("customerPhone".into(), json!(phone));
    o.insert("itemCount".into(), json!(count));
    o.insert("orderTotal".into(), json!(total));
    if let Some(ord) = order {
        let items = item_previews(ord);
        if !items.is_empty() {
            o.insert("items".into(), Value::Array(items));
        }
    }
    Value::Object(o)
}

/// Node toOrderPreview.
pub fn order_preview(o: &Value, status_map: &std::collections::HashMap<String, String>) -> Value {
    let (name, phone, count, total) = order_facts(Some(o));
    let next: Vec<Value> = o
        .get("status")
        .and_then(|s| s.get("nextStatuses"))
        .and_then(|v| v.as_array())
        .map(|a| {
            a.iter()
                .filter_map(|sid| sid.as_str())
                .map(|sid| {
                    json!({"id": sid,
                           "name": status_map.get(sid).cloned().unwrap_or_else(|| sid.to_string())})
                })
                .filter(|s| {
                    s.get("name")
                        .and_then(|v| v.as_str())
                        .is_some_and(|n| !n.is_empty())
                })
                .collect()
        })
        .unwrap_or_default();
    let mut out = serde_json::Map::new();
    out.insert("id".into(), o.get("id").cloned().unwrap_or(Value::Null));
    out.insert(
        "displayId".into(),
        o.get("displayId").cloned().unwrap_or(Value::Null),
    );
    out.insert(
        "status".into(),
        json!(
            o.get("status")
                .and_then(|s| s.get("name"))
                .and_then(|v| v.as_str())
                .unwrap_or("")
        ),
    );
    out.insert(
        "kind".into(),
        json!(o.get("kind").and_then(|v| v.as_str()).unwrap_or("SALE")),
    );
    out.insert("allowedStatuses".into(), Value::Array(next));
    out.insert("customerName".into(), json!(name));
    out.insert("customerPhone".into(), json!(phone));
    out.insert("itemCount".into(), json!(count));
    out.insert("orderTotal".into(), json!(total));
    let items = item_previews(o);
    if !items.is_empty() {
        out.insert("items".into(), Value::Array(items));
    }
    Value::Object(out)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn normalize_cases() {
        assert_eq!(
            normalize_identifier("  ord-260930-0001 "),
            "ORD-260930-0001"
        );
        assert_eq!(
            normalize_identifier("https://shop.example/orders/ORD-260930-0001"),
            "ORD-260930-0001"
        );
        assert_eq!(normalize_identifier("sf  12345"), "SF 12345");
        assert!(is_order_number("EX-123456-7890"));
        assert!(!is_order_number("ORD-123-7890"));
        assert_eq!(alnum_core("SF-123 45"), "SF12345");
    }
}
