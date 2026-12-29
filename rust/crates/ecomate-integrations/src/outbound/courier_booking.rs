//! Courier booking legs (wave 19a): Pathao/RedX/Carrybee dispatch
//! payloads + Steadfast/Pathao bulk + Steadfast payments/returns/
//! police-stations. Node evidence: courier-manager.service.ts
//! dispatch{Steadfast,Pathao,Redx,Carrybee}, buildPathaoOrderPayload,
//! bulkCreate{Steadfast,Pathao}Orders, getSteadfast{Payments,Payment
//! WithConsignments,PoliceStations,ReturnRequest(s)},
//! createSteadfastReturnRequest; courier-settle-guard limits;
//! address-format; orders/order-recipient. Builders/parsers pure +
//! golden-tested; no live call in tests. Retry discipline Node Fix 5:
//! only 5xx/network, 3 attempts, backoff 1s/2s; never 4xx/429.
//! Secrets header-only, never logged; error bodies redact_secrets.
//! Gaps (named in STORES-COURIER-COVERAGE.md): account/set resolution
//! is caller's single credential row; grapheme truncation is char
//! truncation here (Node Intl.Segmenter).

use serde_json::{Value, json};

use super::provider::{Credentials, ProviderError, ProviderHttp, base_url, redact_secrets, urlenc};

fn bad(msg: impl Into<String>) -> ProviderError {
    ProviderError(msg.into())
}

/// Booking failure with Node CourierDispatchError shape fields.
#[derive(Debug)]
pub struct BookingError {
    /// Courier slug.
    pub courier: String,
    /// HTTP status (0 = local validation / exhausted network).
    pub status: u16,
    /// Field+rule message (Node exact where evidence found).
    pub message: String,
    /// Courier field errors verbatim, when sent.
    pub errors: Option<Value>,
}
impl std::fmt::Display for BookingError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.message)
    }
}
impl std::error::Error for BookingError {}
impl From<ProviderError> for BookingError {
    fn from(e: ProviderError) -> Self {
        Self {
            courier: String::new(),
            status: 0,
            message: e.0,
            errors: None,
        }
    }
}
fn berr(courier: &str, status: u16, message: String, errors: Option<Value>) -> BookingError {
    BookingError {
        courier: courier.into(),
        status,
        message,
        errors,
    }
}

// ── Pure helpers (Node ports) ─────────────────────────────────────

/// Node sanitizeCourierText: strip `{ } ; < > $` to space, trim, cap.
/// Char cap (Node grapheme cap — named divergence).
pub fn sanitize(text: &str, max: usize) -> String {
    let stripped: String = text
        .chars()
        .map(|c| if "{};<$>".contains(c) { ' ' } else { c })
        .collect();
    stripped.trim().chars().take(max).collect()
}
fn s(v: Option<&Value>) -> String {
    match v {
        Some(Value::String(x)) => x.clone(),
        Some(Value::Number(n)) => n.to_string(),
        _ => String::new(),
    }
}
fn num(v: Option<&Value>) -> f64 {
    match v {
        Some(Value::Number(n)) => n.as_f64().unwrap_or(0.0),
        Some(Value::String(x)) => x.trim().parse().unwrap_or(0.0),
        _ => 0.0,
    }
}
fn addr(order: &Value) -> Value {
    order
        .get("shippingAddress")
        .cloned()
        .unwrap_or_else(|| json!({}))
}
/// Node orderRecipientRawName: snapshot first+last || guestName.
/// Legacy shippingAddress/customerName fallback kept for rows minted
/// before snapshot columns (wave-14 payload read those).
pub fn raw_name(order: &Value) -> String {
    let full = [
        s(order.get("customerFirstName")),
        s(order.get("customerLastName")),
    ]
    .into_iter()
    .filter(|x| !x.trim().is_empty())
    .collect::<Vec<_>>()
    .join(" ");
    let full = full.trim().to_string();
    if !full.is_empty() {
        return full;
    }
    let a = addr(order);
    for v in [
        order.get("guestName"),
        order.get("customerName"),
        a.get("name"),
    ] {
        let x = s(v);
        if !x.trim().is_empty() {
            return x.trim().to_string();
        }
    }
    String::new()
}
/// Node courierSafeRecipientName: Carrybee 99 verbatim; others 100;
/// Pathao-only `Mx. ` prefix when <3 chars. Empty stays empty.
pub fn safe_name(order: &Value, courier: &str) -> String {
    let full = raw_name(order);
    if full.is_empty() {
        return full;
    }
    if courier == "carrybee" {
        return full.chars().take(99).collect();
    }
    if full.chars().count() > 100 {
        return full.chars().take(100).collect();
    }
    if courier == "pathao" && full.chars().count() < 3 {
        return format!("Mx. {full}");
    }
    full
}
fn require_name(order: &Value, courier: &str, field: &str) -> Result<String, BookingError> {
    let sent = safe_name(order, courier);
    if sent.is_empty() {
        return Err(berr(
            courier,
            0,
            format!(
                "Courier: field '{field}' is required — order '{}' has no recipient name",
                s(order.get("displayId").or_else(|| order.get("id")))
            ),
            Some(json!({field: ["required"]})),
        ));
    }
    Ok(sent)
}
/// Node normalizePhone: digits; 10 → leading 0; >11 → last 11.
pub fn normalize_phone(raw: &str) -> String {
    let digits: String = ecomate_core::phone::fold_bangla_digits(raw)
        .chars()
        .filter(char::is_ascii_digit)
        .collect();
    if digits.len() == 10 {
        format!("0{digits}")
    } else if digits.len() > 11 {
        digits[digits.len() - 11..].to_string()
    } else {
        digits
    }
}
fn recipient_phone(order: &Value) -> String {
    for v in [
        order.get("customerPhone"),
        order.get("guestPhone"),
        order.get("customerPhone"),
    ] {
        let x = s(v);
        if !x.is_empty() {
            return normalize_phone(&x);
        }
    }
    normalize_phone(&s(addr(order).get("phone")))
}
fn secondary_phone(order: &Value, primary: &str) -> Option<String> {
    let own = normalize_phone(&s(order.get("secondaryPhone")));
    if !own.is_empty() {
        return Some(own);
    }
    let a = addr(order);
    let raw = s(a.get("phone"));
    if !raw.is_empty() && raw != primary {
        let n = normalize_phone(&raw);
        if !n.is_empty() {
            return Some(n);
        }
    }
    None
}
/// Node formatCourierAddress: deduped component join, None if empty.
pub fn format_address(a: &Value) -> Option<String> {
    let mut seen: Vec<String> = Vec::new();
    let mut parts: Vec<String> = Vec::new();
    let mut push = |v: Option<&Value>| {
        let x = s(v);
        let x = x.trim();
        if x.is_empty() || seen.iter().any(|k| k == &x.to_lowercase()) {
            return;
        }
        seen.push(x.to_lowercase());
        parts.push(x.to_string());
    };
    push(a.get("addressLine").or_else(|| a.get("address")));
    push(a.get("area"));
    push(a.get("thana").or_else(|| a.get("upazila")));
    push(a.get("district"));
    push(a.get("division"));
    push(
        a.get("postCode")
            .or_else(|| a.get("postal"))
            .or_else(|| a.get("zip")),
    );
    push(a.get("country"));
    if parts.is_empty() {
        None
    } else {
        Some(parts.join(", "))
    }
}
fn items(order: &Value) -> Vec<Value> {
    order
        .get("items")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default()
}
fn item_description(order: &Value) -> Option<String> {
    let list = items(order);
    if list.is_empty() {
        return None;
    }
    let names: Vec<String> = list
        .iter()
        .map(|i| {
            let n = s(i.get("product").and_then(|p| p.get("name")));
            if !n.is_empty() {
                n
            } else {
                let m = s(i.get("manualName"));
                if m.is_empty() { "Product".into() } else { m }
            }
        })
        .collect();
    Some(names.join(", "))
}
/// Node getCollectableAmount.
pub fn collectable(order: &Value) -> f64 {
    if s(order.get("paymentStatus")) == "PAID"
        || s(order.get("paymentOptionType")) == "FULL_PAYMENT"
    {
        return 0.0;
    }
    let total = num(order.get("total"));
    let paid: f64 = order
        .get("payments")
        .and_then(Value::as_array)
        .map(|ps| {
            ps.iter()
                .filter(|p| s(p.get("status")) == "PAID")
                .map(|p| num(p.get("amount")))
                .sum()
        })
        .unwrap_or(0.0);
    if paid > 0.0 {
        return (total - paid).max(0.0);
    }
    if s(order.get("paymentOptionType")) == "PARTIAL_PAYMENT" {
        let partial = num(order.get("partialAmount"));
        if partial != 0.0 {
            return (total - partial).max(0.0);
        }
    }
    total
}
/// Node resolveOrderWeightGrams (fallback 500).
pub fn weight_grams(order: &Value) -> i64 {
    let pos = |v: Option<&Value>| {
        let n = num(v);
        if n > 0.0 { Some(n) } else { None }
    };
    let mut grams = pos(order.get("shippingWeightGram"))
        .or_else(|| pos(order.get("totalWeightGram")))
        .unwrap_or(0.0);
    if grams == 0.0 {
        for i in items(order) {
            if let Some(w) = pos(i.get("weightGram"))
                .or_else(|| pos(i.get("product").and_then(|p| p.get("weightGram"))))
            {
                let qty = num(i.get("quantity"));
                grams += w * if qty == 0.0 { 1.0 } else { qty };
            }
        }
    }
    if grams == 0.0 {
        grams = 500.0;
    }
    grams.round() as i64
}
fn money(v: f64) -> Value {
    if v.fract() == 0.0 && v.abs() < 9e15 {
        json!(v as i64)
    } else {
        json!(v)
    }
}

// ── Payload builders (Node exact fields/caps) ─────────────────────

/// Steadfast single payload (also bulk entry base).
pub fn steadfast_payload(order: &Value) -> Result<Value, BookingError> {
    let a = addr(order);
    let phone = recipient_phone(order);
    let name = require_name(order, "steadfast", "recipient_name")?;
    let mut p = json!({
        "invoice": sanitize(&s(order.get("displayId")), 100),
        "recipient_name": sanitize(&name, 100),
        "recipient_phone": sanitize(&phone, 40),
        "recipient_address": sanitize(&format_address(&a).unwrap_or_else(|| "Dhaka".into()), 490),
        "cod_amount": money(collectable(order)),
        "delivery_type": if s(a.get("deliveryType")) == "hub" { 1 } else { 0 },
    });
    let notes = s(order.get("officeNotes"));
    if !notes.is_empty() {
        p["note"] = json!(sanitize(&notes, 480));
    }
    if let Some(d) = item_description(order) {
        p["item_description"] = json!(sanitize(&d, 255));
    }
    let email = s(order.get("customerEmail"));
    if !email.is_empty() {
        p["recipient_email"] = json!(email);
    }
    if let Some(sec) = secondary_phone(order, &phone) {
        p["alternative_phone"] = json!(sec);
    }
    Ok(p)
}
/// Steadfast bulk entry (extended endpoint per-order fields).
pub fn steadfast_bulk_entry(order: &Value) -> Result<Value, BookingError> {
    let a = addr(order);
    let phone = recipient_phone(order);
    let name = require_name(order, "steadfast", "recipient_name")?;
    let notes = s(order.get("officeNotes"));
    let mut p = json!({
        "invoice": s(order.get("displayId")),
        "recipient_name": name,
        "recipient_phone": phone,
        "recipient_address": sanitize(&format_address(&a).unwrap_or_else(|| "Dhaka".into()), 490),
        "cod_amount": money(collectable(order)),
        "note": if notes.is_empty() { Value::Null } else { json!(notes) },
    });
    let email = s(order.get("customerEmail"));
    if !email.is_empty() {
        p["recipient_email"] = json!(email);
    }
    if let Some(sec) = secondary_phone(order, &phone) {
        p["alternative_phone"] = json!(sec);
    }
    if let Some(d) = item_description(order)
        && !d.is_empty()
    {
        p["item_description"] = json!(sanitize(&d, 255));
    }
    let lot: f64 = items(order).iter().map(|i| num(i.get("quantity"))).sum();
    if lot > 0.0 {
        p["total_lot"] = money(lot);
    }
    Ok(p)
}
/// Pathao single/bulk entry (buildPathaoOrderPayload verbatim).
pub fn pathao_payload(order: &Value, store_id: &str) -> Result<Value, BookingError> {
    let a = addr(order);
    let phone = recipient_phone(order);
    let name = require_name(order, "pathao", "recipient_name")?;
    let kg = ((weight_grams(order) as f64 / 1000.0) * 100.0).round() / 100.0;
    let mut p = json!({
        "store_id": store_id.trim().parse::<i64>().unwrap_or(0),
        "recipient_name": sanitize(&name, 100),
        "recipient_phone": sanitize(&phone, 40),
        "recipient_address": sanitize(&format_address(&a).unwrap_or_else(|| "Dhaka".into()), 220),
        "delivery_type": 48,
        "item_type": 2,
        "item_quantity": items(order).len().max(1),
        "item_weight": kg.clamp(0.5, 10.0),
        "amount_to_collect": money(collectable(order)),
    });
    let display = s(order.get("displayId"));
    if !display.is_empty() {
        p["merchant_order_id"] = json!(sanitize(&display, 100));
    }
    let notes = s(order.get("officeNotes"));
    if !notes.is_empty() {
        p["special_instruction"] = json!(sanitize(&notes, 480));
    }
    if let Some(d) = item_description(order) {
        p["item_description"] = json!(sanitize(&d, 480));
    }
    for (from, to) in [
        ("cityId", "recipient_city"),
        ("zoneId", "recipient_zone"),
        ("areaId", "recipient_area"),
    ] {
        if let Some(v) = a
            .get(from)
            .filter(|v| !v.is_null() && !s(Some(v)).is_empty())
        {
            p[to] = v.clone();
        }
    }
    if let Some(sec) = secondary_phone(order, &phone) {
        p["recipient_secondary_phone"] = json!(sec);
    }
    Ok(p)
}
/// RedX parcel payload; delivery_area_id required (no silent area 1).
pub fn redx_payload(order: &Value, creds: &Credentials) -> Result<Value, BookingError> {
    let a = addr(order);
    let area = num(a.get("deliveryAreaId").or_else(|| a.get("areaId")));
    if !area.is_finite() || area <= 0.0 {
        return Err(berr(
            "redx",
            0,
            format!(
                "RedX: field 'delivery_area_id' is required — order {} has no RedX delivery area on its shipping address, and no default area is assumed.",
                s(order.get("displayId").or_else(|| order.get("id")))
            ),
            Some(json!({"delivery_area_id": ["required"]})),
        ));
    }
    let phone = recipient_phone(order);
    let name = require_name(order, "redx", "customer_name")?;
    let total = num(order.get("total"));
    let district = {
        let d = s(a.get("district"));
        if d.is_empty() { "Dhaka".into() } else { d }
    };
    let list = items(order);
    let details: Vec<Value> = if list.is_empty() {
        vec![json!({"name": "Product", "category": "Apparel", "value": money(total)})]
    } else {
        list.iter()
            .map(|i| {
                let n = s(i.get("product").and_then(|p| p.get("name")));
                let n = if n.is_empty() {
                    let m = s(i.get("manualName"));
                    if m.is_empty() { "Product".into() } else { m }
                } else {
                    n
                };
                json!({"name": n, "category": "Apparel", "value": money(num(i.get("price")))})
            })
            .collect()
    };
    let notes = s(order.get("officeNotes"));
    let mut p = json!({
        "merchant_invoice_id": sanitize(&s(order.get("displayId")), 100),
        "customer_name": sanitize(&name, 100),
        "customer_phone": sanitize(&phone, 40),
        "delivery_area": district,
        "delivery_area_id": money(area),
        "customer_address": sanitize(&format_address(&a).unwrap_or_else(|| "N/A".into()), 490),
        "cash_collection_amount": fmt_amount(collectable(order)),
        "parcel_weight": weight_grams(order).to_string(),
        "instruction": if notes.is_empty() { String::new() } else { sanitize(&notes, 480) },
        "value": fmt_amount(total),
        "is_closed_box": false,
        "parcel_details_json": details,
    });
    if let Some(store) = creds
        .get("pickupStoreId")
        .or_else(|| creds.get("pickup_store_id"))
    {
        p["pickup_store_id"] = json!(store);
    }
    Ok(p)
}
fn fmt_amount(v: f64) -> String {
    if v.fract() == 0.0 {
        format!("{}", v as i64)
    } else {
        format!("{v}")
    }
}
/// Carrybee v2 payload; store_id/collectable/quantity guards Node.
pub fn carrybee_payload(order: &Value, creds: &Credentials) -> Result<Value, BookingError> {
    let store_id = creds.get("storeId").unwrap_or("").trim();
    if store_id.is_empty() {
        return Err(berr(
            "carrybee",
            0,
            "Carrybee: field 'store_id' is required — configure the Store ID in courier settings"
                .into(),
            Some(json!({"store_id": ["required"]})),
        ));
    }
    let collect = collectable(order).round() as i64;
    if collect > 100_000 {
        return Err(berr(
            "carrybee",
            0,
            format!(
                "Carrybee: field 'collectable_amount' exceeds maximum 100000 — order value {collect} cannot be collected in one shipment"
            ),
            Some(json!({"collectable_amount": ["max 100000"]})),
        ));
    }
    let lines = items(order).len().max(1);
    if lines > 200 {
        return Err(berr(
            "carrybee",
            0,
            format!(
                "Carrybee: field 'item_quantity' exceeds maximum 200 — order has {lines} lines"
            ),
            Some(json!({"item_quantity": ["max 200"]})),
        ));
    }
    let a = addr(order);
    let phone = recipient_phone(order);
    let name = require_name(order, "carrybee", "recipient_name")?;
    // resolveCarrybeeAddress: pad short address to >=10, cap 200.
    let mut address = format_address(&a).unwrap_or_default();
    for extra in [
        s(a.get("district")),
        s(a.get("division")),
        s(a.get("country")),
        "Bangladesh".into(),
    ] {
        if address.chars().count() >= 10 {
            break;
        }
        let e = extra.trim();
        if e.is_empty() || address.to_lowercase().contains(&e.to_lowercase()) {
            continue;
        }
        address = if address.is_empty() {
            e.into()
        } else {
            format!("{address}, {e}")
        };
    }
    let mut p = json!({
        "store_id": store_id,
        "merchant_order_id": sanitize(&s(order.get("displayId")), 100),
        "delivery_type": 1,
        "product_type": 1,
        "recipient_phone": sanitize(&phone, 40),
        "recipient_name": sanitize(&name, 99),
        "recipient_address": sanitize(&address, 200),
        "item_weight": weight_grams(order).clamp(1, 25_000),
        "item_quantity": lines,
        "collectable_amount": collect.max(0),
    });
    if let Some(sec) = secondary_phone(order, &phone) {
        // Doc spelling verbatim (Node).
        p["recipient_secendary_phone"] = json!(sec);
    }
    for (from, to) in [
        ("cityId", "city_id"),
        ("zoneId", "zone_id"),
        ("areaId", "area_id"),
    ] {
        let raw = s(a.get(from));
        if !raw.trim().is_empty()
            && let Ok(n) = raw.trim().parse::<f64>()
        {
            p[to] = money(n);
        }
    }
    let notes = s(order.get("officeNotes"));
    if !notes.is_empty() {
        p["special_instruction"] = json!(sanitize(&notes, 254));
    }
    if let Some(d) = item_description(order) {
        p["product_description"] = json!(sanitize(&d, 254));
    }
    Ok(p)
}

// ── Error shaping (Node Fix 5) ────────────────────────────────────

fn first_rule(v: &Value) -> String {
    match v {
        Value::String(x) => x.clone(),
        Value::Array(a) => a.first().map(first_rule).unwrap_or_default(),
        Value::Object(o) => o
            .get("type")
            .map(|t| s(Some(t)))
            .filter(|x| !x.is_empty())
            .unwrap_or_else(|| v.to_string().chars().take(160).collect()),
        _ => s(Some(v)),
    }
}
fn field_segments(errors: &Value) -> String {
    errors
        .as_object()
        .map(|o| {
            o.iter()
                .map(|(f, r)| format!("field '{f}' {}", first_rule(r)))
                .collect::<Vec<_>>()
                .join("; ")
        })
        .unwrap_or_default()
}
fn auth_hint(courier: &str, status: u16) -> String {
    let display = match courier {
        "steadfast" => "Steadfast",
        "pathao" => "Pathao",
        "redx" => "RedX",
        "carrybee" => "Carrybee",
        other => other,
    };
    match status {
        401 => format!(
            " Fix the {display} API keys — do not retry.{}",
            if courier == "steadfast" {
                " (Steadfast locks out after 10 failures in 5 minutes — 429 for 60 minutes, correct keys included.)"
            } else {
                ""
            }
        ),
        429 => format!(
            " Rate limited / locked out — back off, do not retry in a loop.{}",
            if courier == "steadfast" {
                " (Steadfast refuses for 60 minutes after 10 failures in 5 minutes.)"
            } else {
                ""
            }
        ),
        _ => String::new(),
    }
}
fn parse_body(raw: &str) -> Option<Value> {
    serde_json::from_str::<Value>(raw)
        .ok()
        .filter(Value::is_object)
}
/// Permanent (4xx / business rejection) error, Node message shapes.
pub fn permanent_error(courier: &str, status: u16, raw: &str) -> BookingError {
    let data = parse_body(raw);
    let display = match courier {
        "steadfast" => "Steadfast",
        "pathao" => "Pathao",
        "redx" => "RedX",
        "carrybee" => "Carrybee",
        other => other,
    };
    let Some(data) = data else {
        let body = redact_secrets(raw.trim());
        let msg = if courier == "steadfast" {
            if body.is_empty() {
                format!("Steadfast API rejected the request (HTTP {status}) — empty response body")
            } else {
                format!(
                    "Steadfast API rejected the request (HTTP {status}): {}",
                    body.chars().take(200).collect::<String>()
                )
            }
        } else {
            format!(
                "{display} API error (HTTP {status}): {}",
                if body.is_empty() {
                    "(empty response body)".into()
                } else {
                    body.chars().take(500).collect::<String>()
                }
            )
        };
        return berr(courier, status, msg + &auth_hint(courier, status), None);
    };
    let api_msg = {
        let m = s(data.get("message"));
        if m.is_empty() {
            s(data.get("error").filter(|v| v.is_string()))
        } else {
            m
        }
    };
    let errors = match courier {
        "carrybee" => data.get("causes").filter(|v| v.is_object()).cloned(),
        _ => data.get("errors").filter(|v| v.is_object()).cloned(),
    };
    let mut msg = if let Some(e) = &errors {
        format!(
            "{display}: {} — {}",
            if api_msg.is_empty() {
                match courier {
                    "pathao" => "Pathao dispatch failed",
                    "redx" => "RedX dispatch failed",
                    "carrybee" => "Carrybee dispatch failed",
                    _ => "request rejected",
                }
            } else {
                &api_msg
            },
            field_segments(e)
        )
    } else if !api_msg.is_empty() {
        format!("{display}: {api_msg}")
    } else if courier == "steadfast" {
        format!(
            "Steadfast API error (HTTP {status}): {}",
            redact_secrets(raw).chars().take(500).collect::<String>()
        )
    } else {
        format!(
            "{display}: {}",
            match courier {
                "pathao" => "Pathao dispatch failed",
                "redx" => "RedX dispatch failed",
                "carrybee" => "Carrybee dispatch failed",
                _ => "request rejected",
            }
        )
    };
    let mut out_errors = errors;
    if courier == "pathao" {
        let (ty, code) = (data.get("type"), data.get("code"));
        if ty.is_some() || code.is_some() {
            msg += &format!(
                " (type: {}, code: {})",
                ty.map(|v| s(Some(v))).unwrap_or_else(|| "?".into()),
                code.map(|v| s(Some(v))).unwrap_or_else(|| "?".into())
            );
            if out_errors.is_none() {
                let mut o = json!({});
                if let Some(t) = ty {
                    o["type"] = t.clone();
                }
                if let Some(c) = code {
                    o["code"] = c.clone();
                }
                out_errors = Some(o);
            }
        }
    }
    berr(
        courier,
        status,
        msg + &auth_hint(courier, status),
        out_errors,
    )
}
/// Steadfast bulk per-entry failure (codes or sentences, Node).
pub fn steadfast_bulk_entry_error(result: &Value) -> (String, Value) {
    const RULES: [(&str, &str); 13] = [
        ("INVOICE_IS_REQUIRED", "field 'invoice' is required"),
        (
            "INVOICE_MUST_BE_ALPHA_NUM_DASH_UNDERSCORE",
            "field 'invoice' must use only letters, digits, hyphens and underscores",
        ),
        (
            "INVOICE_LENGTH_SHOULD_BE_LESS_THAN_100_CHARS",
            "field 'invoice' must be shorter than 100 chars",
        ),
        (
            "THIS_INVOICE_ALREADY_EXISTS",
            "field 'invoice' already booked — safe to skip, a retry will not double-book",
        ),
        (
            "RECEIVER_NAME_IS_REQUIRED",
            "field 'recipient_name' is required",
        ),
        (
            "RECEIVER_NAME_LENGTH_SHOULD_BE_LESS_THAN_100_CHARS",
            "field 'recipient_name' must be shorter than 100 chars",
        ),
        (
            "RECEIVER_PHONE_IS_REQUIRED",
            "field 'recipient_phone' is required",
        ),
        (
            "RECEIVER_PHONE_LENGTH_SHOULD_BE_LESS_THAN_40_CHARS",
            "field 'recipient_phone' must be shorter than 40 chars",
        ),
        (
            "RECEIVER_ADDRESS_IS_REQUIRED",
            "field 'recipient_address' is required",
        ),
        (
            "RECEIVER_ADDRESS_LENGTH_SHOULD_BE_LESS_THAN_500_CHARS",
            "field 'recipient_address' must be shorter than 500 chars",
        ),
        (
            "RECEIVER_NOTE_LENGTH_SHOULD_BE_LESS_THAN_500_CHARS",
            "field 'note' must be shorter than 500 chars",
        ),
        ("COD_AMOUNT_ERROR", "field 'cod_amount' is required"),
        ("ERROR", "field 'cod_amount' must be a number"),
    ];
    let invoice = s(result.get("invoice"));
    let codes: Vec<String> = match result.get("error") {
        Some(Value::Array(a)) => a.iter().map(|c| s(Some(c))).collect(),
        Some(Value::String(x)) if !x.trim().is_empty() => match serde_json::from_str::<Value>(x) {
            Ok(Value::Array(a)) => a.iter().map(|c| s(Some(c))).collect(),
            _ => vec![x.clone()],
        },
        _ => Vec::new(),
    };
    if codes.is_empty() {
        let msg = {
            let m = s(result.get("message"));
            if m.is_empty() { "Failed".into() } else { m }
        };
        return (
            format!("Steadfast [{invoice}]: {msg}"),
            json!({"invoice": invoice}),
        );
    }
    let known = codes.iter().any(|c| RULES.iter().any(|(k, _)| k == c));
    let rules: Vec<String> = codes
        .iter()
        .map(|c| {
            RULES
                .iter()
                .find(|(k, _)| k == c)
                .map(|(_, r)| r.to_string())
                .unwrap_or_else(|| c.clone())
        })
        .collect();
    (
        format!(
            "Steadfast [{invoice}]: {}{}",
            rules.join("; "),
            if known {
                format!(" ({})", codes.join(", "))
            } else {
                String::new()
            }
        ),
        json!({"codes": codes, "invoice": invoice}),
    )
}

// ── HTTP booking legs ─────────────────────────────────────────────

type BResult = Result<Value, BookingError>;

impl ProviderHttp {
    /// 3-attempt retry: 5xx/network only (Node Fix 5).
    async fn booking_call(
        &self,
        courier: &str,
        url: &str,
        headers: &[(&str, String)],
        body: &Value,
    ) -> Result<(u16, String), BookingError> {
        let mut last = String::new();
        for attempt in 1..=3u32 {
            match self
                .raw_fetch(
                    reqwest::Method::POST,
                    url.to_string(),
                    headers,
                    Some(body.clone()),
                )
                .await
            {
                Ok((status, raw)) if status < 500 => return Ok((status, raw)),
                Ok((status, raw)) => {
                    last = format!(
                        "{} API error (HTTP {status}): {}",
                        display(courier),
                        redact_secrets(&raw).chars().take(500).collect::<String>()
                    );
                    if attempt == 3 {
                        return Err(berr(
                            courier,
                            0,
                            format!("{}: {last} (retried 3 attempts)", display(courier)),
                            None,
                        ));
                    }
                }
                Err(e) => {
                    last = e.0;
                    if attempt == 3 {
                        return Err(berr(
                            courier,
                            0,
                            format!("{}: {last} (retried 3 attempts)", display(courier)),
                            None,
                        ));
                    }
                }
            }
            tokio::time::sleep(std::time::Duration::from_millis(
                1000 * 2u64.pow(attempt - 1),
            ))
            .await;
        }
        Err(berr(courier, 0, last, None))
    }
    fn steadfast_headers(
        &self,
        c: &Credentials,
    ) -> Result<Vec<(&'static str, String)>, BookingError> {
        let (Some(k), Some(sec)) = (c.get("apiKey"), c.get("secretKey")) else {
            return Err(bad("Steadfast API key/secret not configured").into());
        };
        Ok(vec![
            ("Content-Type", "application/json".into()),
            ("Api-Key", k.into()),
            ("Secret-Key", sec.into()),
        ])
    }
    /// Book one order with any courier → Node dispatchOne result
    /// `{consignmentId?, trackingCode?, trackingUrl?}`.
    pub async fn book(&self, courier: &str, c: &Credentials, order: &Value) -> BResult {
        match courier {
            "steadfast" => self.book_steadfast(c, order).await,
            "pathao" => self.book_pathao(c, order).await,
            "redx" => self.book_redx(c, order).await,
            "carrybee" => self.book_carrybee(c, order).await,
            other => Err(bad(format!("Unknown courier: {other}")).into()),
        }
    }
    async fn book_steadfast(&self, c: &Credentials, order: &Value) -> BResult {
        let headers = self.steadfast_headers(c)?;
        let payload = steadfast_payload(order)?;
        let url = format!("{}/create_order", base_url("steadfast", &c.mode));
        let (status, raw) = self
            .booking_call("steadfast", &url, &headers, &payload)
            .await?;
        let Some(data) = parse_body(&raw) else {
            return Err(permanent_error("steadfast", status, &raw));
        };
        let cons = data
            .get("consignment")
            .cloned()
            .unwrap_or_else(|| json!({}));
        let ok = data.get("status").and_then(Value::as_i64) == Some(200)
            || cons
                .get("consignment_id")
                .is_some_and(|v| !s(Some(v)).is_empty());
        if !ok || !(200..300).contains(&status) {
            return Err(permanent_error("steadfast", status, &raw));
        }
        Ok(json!({
            "consignmentId": s(cons.get("consignment_id").or_else(|| data.get("consignment_id"))),
            "trackingCode": s(cons.get("tracking_code").or_else(|| data.get("tracking_code"))),
            "trackingUrl": s(cons.get("tracking_link").or_else(|| data.get("tracking_link"))),
        }))
    }
    async fn book_pathao(&self, c: &Credentials, order: &Value) -> BResult {
        let store_id = c.get("storeId").unwrap_or("1");
        let payload = pathao_payload(order, store_id)?;
        let token = self.pathao_token(c).await.map_err(BookingError::from)?;
        let url = format!("{}/aladdin/api/v1/orders", base_url("pathao", &c.mode));
        let headers = vec![
            ("Content-Type", "application/json".into()),
            ("Authorization", format!("Bearer {token}")),
        ];
        let (status, raw) = self
            .booking_call("pathao", &url, &headers, &payload)
            .await?;
        let data = parse_body(&raw);
        let cid = data
            .as_ref()
            .and_then(|d| d.get("data"))
            .map(|d| s(d.get("consignment_id")))
            .unwrap_or_default();
        if !(200..300).contains(&status) || cid.is_empty() {
            return Err(permanent_error("pathao", status, &raw));
        }
        Ok(json!({"consignmentId": cid, "trackingCode": cid,
            "trackingUrl": format!("https://merchant.pathao.com/tracking?consignment_id={}", urlenc(&cid))}))
    }
    async fn book_redx(&self, c: &Credentials, order: &Value) -> BResult {
        let token = c
            .get("apiKey")
            .ok_or_else(|| BookingError::from(bad("RedX API token not configured")))?;
        let payload = redx_payload(order, c)?;
        let url = format!("{}/parcel", base_url("redx", &c.mode));
        let headers = vec![
            ("Content-Type", "application/json".into()),
            ("API-ACCESS-TOKEN", format!("Bearer {token}")),
        ];
        let (status, raw) = self.booking_call("redx", &url, &headers, &payload).await?;
        let data = parse_body(&raw);
        let tracking = data
            .as_ref()
            .map(|d| {
                let t = s(d.get("tracking_id"));
                if t.is_empty() {
                    s(d.get("data").and_then(|x| x.get("tracking_id")))
                } else {
                    t
                }
            })
            .unwrap_or_default();
        if !(200..300).contains(&status) || tracking.trim().is_empty() {
            return Err(permanent_error("redx", status, &raw));
        }
        Ok(json!({"consignmentId": tracking, "trackingCode": tracking}))
    }
    async fn book_carrybee(&self, c: &Credentials, order: &Value) -> BResult {
        let headers = self.carrybee_headers(c).map_err(BookingError::from)?;
        let payload = carrybee_payload(order, c)?;
        let url = format!("{}/api/v2/orders", base_url("carrybee", &c.mode));
        let (status, raw) = self
            .booking_call("carrybee", &url, &headers, &payload)
            .await?;
        let data = parse_body(&raw);
        let cid = data
            .as_ref()
            .and_then(|d| d.get("data"))
            .and_then(|d| d.get("order"))
            .map(|o| s(o.get("consignment_id")))
            .unwrap_or_default();
        let ok = data.as_ref().and_then(|d| d.get("error")) == Some(&Value::Bool(false));
        if !(200..300).contains(&status) || !ok || cid.is_empty() {
            return Err(permanent_error("carrybee", status, &raw));
        }
        Ok(json!({"consignmentId": cid, "trackingCode": cid}))
    }
    /// Steadfast bulk (extended) → Node `{success, failed}`.
    pub async fn steadfast_bulk(&self, c: &Credentials, orders: &[Value]) -> BResult {
        if orders.len() > 500 {
            return Err(bad("Maximum 500 orders allowed per bulk request").into());
        }
        let headers = self.steadfast_headers(c)?;
        let mut entries = Vec::new();
        let mut failed: Vec<Value> = Vec::new();
        for o in orders {
            match steadfast_bulk_entry(o) {
                Ok(e) => entries.push(e),
                Err(e) => failed.push(json!({
                    "orderId": s(o.get("displayId").or_else(|| o.get("id"))),
                    "message": e.message, "courier": "steadfast",
                    "errors": e.errors,
                })),
            }
        }
        if entries.is_empty() {
            return Ok(json!({"success": [], "failed": failed}));
        }
        let url = format!(
            "{}/create_order/bulk-order/extended",
            base_url("steadfast", &c.mode)
        );
        let body = json!({"data": entries});
        let (status, raw) = self
            .booking_call("steadfast", &url, &headers, &body)
            .await?;
        let Some(data) = parse_body(&raw) else {
            return Err(permanent_error("steadfast", status, &raw));
        };
        if !(200..300).contains(&status) {
            return Err(permanent_error("steadfast", status, &raw));
        }
        let mut success = Vec::new();
        for r in data
            .get("data")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default()
        {
            let invoice = s(r.get("invoice"));
            let cid = s(r.get("consignment_id"));
            if s(r.get("status")) == "success" && !cid.is_empty() {
                success.push(json!({
                    "orderId": invoice, "consignmentId": cid,
                    "trackingCode": s(r.get("tracking_code")),
                    "trackingUrl": s(r.get("tracking_link")),
                }));
            } else {
                let (message, errors) = steadfast_bulk_entry_error(&r);
                failed.push(json!({"orderId": invoice, "message": message,
                    "courier": "steadfast", "errors": errors}));
            }
        }
        Ok(json!({"success": success, "failed": failed}))
    }
    /// Pathao bulk → Node accepted/async shape.
    pub async fn pathao_bulk(&self, c: &Credentials, orders: &[Value]) -> BResult {
        if orders.is_empty() {
            return Err(bad("No orders to dispatch").into());
        }
        let store_id = c.get("storeId").unwrap_or("1");
        let mut entries = Vec::new();
        for o in orders {
            entries.push(pathao_payload(o, store_id)?);
        }
        let token = self.pathao_token(c).await.map_err(BookingError::from)?;
        let url = format!("{}/aladdin/api/v1/orders/bulk", base_url("pathao", &c.mode));
        let headers = vec![
            ("Content-Type", "application/json; charset=UTF-8".into()),
            ("Authorization", format!("Bearer {token}")),
        ];
        let body = json!({"orders": entries});
        let (status, raw) = self.booking_call("pathao", &url, &headers, &body).await?;
        let data = parse_body(&raw);
        let accepted = data.as_ref().and_then(|d| d.get("data")) == Some(&Value::Bool(true))
            && (data
                .as_ref()
                .and_then(|d| d.get("code"))
                .and_then(Value::as_i64)
                == Some(202)
                || status == 202);
        if !(200..300).contains(&status) || !accepted {
            let mut e = permanent_error("pathao", status, &raw);
            if (200..300).contains(&status) {
                let m = data
                    .as_ref()
                    .map(|d| s(d.get("message")))
                    .filter(|m| !m.is_empty())
                    .unwrap_or_else(|| "bulk request not accepted".into());
                e.message = format!("Pathao bulk: {m}");
            } else if let Some(d) = &data {
                let m = s(d.get("message"));
                e.message = format!(
                    "Pathao bulk: {}",
                    if m.is_empty() {
                        "bulk dispatch failed"
                    } else {
                        &m
                    }
                ) + &auth_hint("pathao", status);
            }
            return Err(e);
        }
        let message = "Pathao bulk accepted, processing — results arrive automatically; check the dispatch list.";
        let results: Vec<Value> = orders
            .iter()
            .zip(entries.iter())
            .map(|(o, e)| {
                let display = s(o.get("displayId"));
                let merchant = if display.is_empty() {
                    s(e.get("merchant_order_id"))
                } else {
                    display
                };
                json!({
                    "id": s(o.get("id")),
                    "merchant_order_id": merchant,
                    "displayId": o.get("displayId").cloned().unwrap_or(Value::Null),
                    "ok": true, "accepted": true, "message": message,
                })
            })
            .collect();
        Ok(json!({"accepted": true, "message": message,
            "count": orders.len(), "results": results}))
    }
    async fn steadfast_get(&self, c: &Credentials, path: &str) -> BResult {
        let headers = self.steadfast_headers(c)?;
        let url = format!("{}{path}", base_url("steadfast", &c.mode));
        let (status, raw) = self
            .raw_fetch(reqwest::Method::GET, url, &headers, None)
            .await
            .map_err(BookingError::from)?;
        if !(200..300).contains(&status) {
            return Err(permanent_error("steadfast", status, &raw));
        }
        parse_body(&raw).ok_or_else(|| permanent_error("steadfast", status, &raw))
    }
    /// GET /payments (page, all-pages aggregate, or single — Node).
    pub async fn steadfast_payments(
        &self,
        c: &Credentials,
        page: Option<i64>,
        all: Option<bool>,
    ) -> BResult {
        if let Some(p) = page {
            return self.steadfast_get(c, &format!("/payments?page={p}")).await;
        }
        if all == Some(false) {
            return self.steadfast_get(c, "/payments").await;
        }
        let mut items = Vec::new();
        let mut first: Option<Value> = None;
        for p in 1..=100 {
            let res = self
                .steadfast_get(c, &format!("/payments?page={p}"))
                .await?;
            if first.is_none() {
                first = Some(res.clone());
            }
            let page_items = res
                .get("payments")
                .or_else(|| res.get("data"))
                .and_then(Value::as_array)
                .cloned()
                .unwrap_or_default();
            if page_items.is_empty() {
                break;
            }
            items.extend(page_items);
        }
        let mut out = first.unwrap_or_else(|| json!({"payments": [], "pages": 0}));
        out["payments"] = json!(items);
        Ok(out)
    }
    /// GET /payments/{id}.
    pub async fn steadfast_payment(&self, c: &Credentials, id: &str) -> BResult {
        self.steadfast_get(c, &format!("/payments/{}", urlenc(id)))
            .await
    }
    /// GET /police_stations.
    pub async fn steadfast_police_stations(&self, c: &Credentials) -> BResult {
        self.steadfast_get(c, "/police_stations").await
    }
    /// GET /get_return_request/{id}.
    pub async fn steadfast_return(&self, c: &Credentials, id: &str) -> BResult {
        self.steadfast_get(c, &format!("/get_return_request/{id}"))
            .await
    }
    /// GET /get_return_requests (page/all aggregate — Node).
    pub async fn steadfast_returns(
        &self,
        c: &Credentials,
        page: Option<i64>,
        all: Option<bool>,
    ) -> BResult {
        if let Some(p) = page {
            return self
                .steadfast_get(c, &format!("/get_return_requests?page={p}"))
                .await;
        }
        if all == Some(false) {
            return self.steadfast_get(c, "/get_return_requests").await;
        }
        let mut items = Vec::new();
        let mut first: Option<Value> = None;
        let mut list_key: Option<String> = None;
        for p in 1..=100 {
            let res = self
                .steadfast_get(c, &format!("/get_return_requests?page={p}"))
                .await?;
            if first.is_none() {
                list_key = [
                    "data",
                    "return_requests",
                    "returns",
                    "payments",
                    "results",
                    "items",
                ]
                .iter()
                .find(|k| res.get(**k).is_some_and(Value::is_array))
                .map(|k| k.to_string())
                .or_else(|| {
                    res.as_object()
                        .and_then(|o| o.iter().find(|(_, v)| v.is_array()).map(|(k, _)| k.clone()))
                });
                first = Some(res.clone());
            }
            let page_items = list_key
                .as_ref()
                .and_then(|k| res.get(k))
                .and_then(Value::as_array)
                .cloned()
                .unwrap_or_default();
            if page_items.is_empty() {
                break;
            }
            items.extend(page_items);
        }
        let mut out = first.unwrap_or_else(|| json!({"data": [], "pages": 0}));
        if let Some(k) = list_key {
            let empty = items.is_empty();
            out[&k] = json!(items);
            if empty {
                out["pages"] = json!(0);
            }
        } else {
            out["pages"] = json!(1);
        }
        Ok(out)
    }
    /// POST /create_return_request (only present fields — Node).
    pub async fn steadfast_create_return(&self, c: &Credentials, body: &Value) -> BResult {
        let headers = self.steadfast_headers(c)?;
        let mut payload = json!({});
        for k in ["consignment_id", "invoice", "tracking_code", "reason"] {
            if let Some(v) = body
                .get(k)
                .filter(|v| !v.is_null() && !s(Some(v)).is_empty())
            {
                payload[k] = v.clone();
            }
        }
        let url = format!("{}/create_return_request", base_url("steadfast", &c.mode));
        let (status, raw) = self
            .raw_fetch(reqwest::Method::POST, url, &headers, Some(payload))
            .await
            .map_err(BookingError::from)?;
        if !(200..300).contains(&status) {
            return Err(permanent_error("steadfast", status, &raw));
        }
        parse_body(&raw).ok_or_else(|| permanent_error("steadfast", status, &raw))
    }
}
fn display(courier: &str) -> &'static str {
    match courier {
        "steadfast" => "Steadfast",
        "pathao" => "Pathao",
        "redx" => "RedX",
        "carrybee" => "Carrybee",
        _ => "Courier",
    }
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used)]
mod tests {
    use super::*;
    fn order() -> Value {
        json!({
            "id": "o1", "displayId": "ORD-1", "total": "810.45",
            "customerFirstName": "Ab", "customerPhone": "+8801712345678",
            "customerEmail": "a@b.c", "officeNotes": "call; first",
            "shippingAddress": {"address": "House 1, Road 2", "district": "Dhaka",
                "phone": "01812345678", "cityId": 1, "zoneId": 2, "areaId": 3,
                "deliveryAreaId": 10},
            "items": [{"manualName": "Panjabi", "quantity": 2, "price": "400",
                       "product": {"name": "Panjabi", "weightGram": 300}}],
            "payments": [{"status": "PAID", "amount": "10.45"}]
        })
    }
    fn creds(pairs: &[(&str, &str)]) -> Credentials {
        let mut c = Credentials::default();
        for (k, v) in pairs {
            c.fields.insert(k.to_string(), v.to_string());
        }
        c
    }
    #[test]
    fn helpers_node_rules() {
        assert_eq!(sanitize(" a{b};c ", 100), "a b  c");
        assert_eq!(normalize_phone("+8801712345678"), "01712345678");
        assert_eq!(normalize_phone("1712345678"), "01712345678");
        assert_eq!(collectable(&order()), 800.0);
        assert_eq!(weight_grams(&order()), 600);
        assert_eq!(safe_name(&order(), "pathao"), "Mx. Ab");
        assert_eq!(safe_name(&order(), "steadfast"), "Ab");
        assert_eq!(
            format_address(&json!({"address": "Dhaka", "district": "dhaka"})).unwrap(),
            "Dhaka"
        );
    }
    #[test]
    fn payloads_node_fields() {
        let o = order();
        let p = steadfast_payload(&o).unwrap();
        assert_eq!(p["invoice"], "ORD-1");
        assert_eq!(p["cod_amount"], 800);
        assert_eq!(p["note"], "call  first");
        assert_eq!(p["alternative_phone"], "01812345678");
        let p = pathao_payload(&o, "7").unwrap();
        assert_eq!(p["store_id"], 7);
        assert_eq!(p["recipient_name"], "Mx. Ab");
        assert_eq!(p["delivery_type"], 48);
        assert_eq!(p["item_weight"], 0.6);
        assert_eq!(p["recipient_city"], 1);
        let p = redx_payload(&o, &creds(&[("pickupStoreId", "9")])).unwrap();
        assert_eq!(p["delivery_area_id"], 10);
        assert_eq!(p["cash_collection_amount"], "800");
        assert_eq!(p["parcel_weight"], "600");
        assert_eq!(p["pickup_store_id"], "9");
        let p = carrybee_payload(&o, &creds(&[("storeId", "s1")])).unwrap();
        assert_eq!(p["store_id"], "s1");
        assert_eq!(p["recipient_secendary_phone"], "01812345678");
        assert_eq!(p["collectable_amount"], 800);
        assert_eq!(p["city_id"], 1);
    }
    #[test]
    fn validation_messages_node_exact() {
        let mut o = order();
        o["shippingAddress"] = json!({"address": "x"});
        let e = redx_payload(&o, &creds(&[])).unwrap_err();
        assert!(e.message.contains("field 'delivery_area_id' is required"));
        let e = carrybee_payload(&order(), &creds(&[])).unwrap_err();
        assert!(e.message.contains("field 'store_id' is required"));
        let mut o = order();
        o["customerFirstName"] = json!("");
        let e = steadfast_payload(&o).unwrap_err();
        assert!(e.message.contains("field 'recipient_name' is required"));
    }
    #[test]
    fn error_shaping_and_bulk_codes() {
        let e = permanent_error(
            "pathao",
            422,
            r#"{"message":"bad","type":"error","code":422,"errors":{"recipient_phone":["invalid"]}}"#,
        );
        assert!(e.message.contains("field 'recipient_phone' invalid"));
        assert!(e.message.contains("(type: error, code: 422)"));
        let (m, errs) = steadfast_bulk_entry_error(
            &json!({"invoice": "ORD-1", "error": "[\"THIS_INVOICE_ALREADY_EXISTS\"]"}),
        );
        assert!(m.contains("already booked"));
        assert_eq!(errs["codes"][0], "THIS_INVOICE_ALREADY_EXISTS");
        let e = permanent_error("steadfast", 401, "Account is not active!");
        assert!(e.message.contains("do not retry"));
    }
}
