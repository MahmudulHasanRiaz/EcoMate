//! Pricing document pure layer (Node pricing-document.ts parse /
//! resolve / build + plan-price.ts). Money is exact Decimal from
//! the JSON number's decimal text; never f64 arithmetic.

use std::str::FromStr;

use rust_decimal::{Decimal, RoundingStrategy};
use serde_json::{Map, Number, Value, json};

use super::catalogue::FEATURE_KEYS;

pub(super) const LIMIT_KEYS: [&str; 18] = [
    "products",
    "staff_users",
    "orders_per_month",
    "storage_mb",
    "woocommerce_stores",
    "shopify_stores",
    "custom_stores",
    "warehouses",
    "courier_accounts_per_courier",
    "courier_accounts_steadfast",
    "courier_accounts_pathao",
    "courier_accounts_redx",
    "courier_accounts_carrybee",
    "landing_pages",
    "tracking_groups_meta",
    "tracking_groups_tiktok",
    "tracking_groups_ga4",
    "tracking_groups_clarity",
];
pub(super) const BILLING_CYCLES: [&str; 3] = ["MONTHLY", "YEARLY", "WEEKLY_7D"];
pub(super) const METER_KEYS: [&str; 6] = [
    "orders_per_month",
    "sync_operations",
    "swu",
    "tracked_events",
    "emails_sent",
    "storage_gb_months",
];
pub(super) const METER_WINDOWS: [&str; 2] = ["BILLING_PERIOD", "CALENDAR_MONTH"];
pub(super) const BLOCKING_AREAS: [&str; 5] = [
    "orders",
    "pos",
    "storefront_checkout",
    "products",
    "admin_writes",
];
pub(super) const BLOCKING_MODES: [&str; 2] = ["grace_then_block", "block_immediately"];
pub(super) const FEATURE_PRICE_PERIODS: [&str; 4] =
    ["MONTHLY", "YEARLY", "ONE_TIME", "CUSTOM_DAYS"];

pub(super) fn is_limit_key(k: &str) -> bool {
    LIMIT_KEYS.contains(&k)
}
pub(super) fn unknown_feature_keys(keys: &[String]) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    for k in keys {
        if k != "*" && !FEATURE_KEYS.contains(&k.as_str()) && !out.contains(k) {
            out.push(k.clone());
        }
    }
    out
}

/// Exact Decimal from a JSON number token text.
pub(super) fn decimal_of(v: &Value) -> Option<Decimal> {
    v.as_number()
        .and_then(|n| Decimal::from_str(&n.to_string()).ok())
}
pub(super) fn is_non_negative_number(v: Option<&Value>) -> bool {
    v.and_then(decimal_of).is_some_and(|d| d >= Decimal::ZERO)
}
pub(super) fn is_integer(v: Option<&Value>) -> bool {
    v.and_then(decimal_of)
        .is_some_and(|d| d.fract() == Decimal::ZERO)
}
pub(super) fn int_of(v: Option<&Value>) -> Option<i64> {
    let d = v.and_then(decimal_of)?;
    if d.fract() != Decimal::ZERO {
        return None;
    }
    d.to_string().parse::<i64>().ok()
}

/// Decimal(12,2) bind text, HALF_UP (Node moneyText).
pub(super) fn money_text(d: Decimal) -> String {
    format!(
        "{:.2}",
        d.round_dp_with_strategy(2, RoundingStrategy::MidpointAwayFromZero)
    )
}

/// Node Number(Decimal) JSON value from exact text, else null.
pub(super) fn decimal_to_number(v: Option<&Value>) -> Value {
    let Some(v) = v else { return Value::Null };
    let text = match v {
        Value::String(s) => s.clone(),
        Value::Number(n) => n.to_string(),
        _ => return Value::Null,
    };
    match Decimal::from_str(&text) {
        Ok(d) => Number::from_str(&d.normalize().to_string())
            .map(Value::Number)
            .unwrap_or(Value::Null),
        Err(_) => Value::Null,
    }
}

/// Node template interpolation of a Decimal amount (trim zeros).
pub(super) fn fmt_amount(d: Decimal) -> String {
    d.normalize().to_string()
}

fn obj(v: Option<&Value>) -> Option<&Map<String, Value>> {
    v.and_then(Value::as_object)
}

/// Lenient read parse (Node parsePricingDocument).
pub(crate) fn parse_pricing(value: Option<&Value>) -> Value {
    let mut doc = Map::new();
    doc.insert("pricingVersion".into(), json!(1));
    let Some(value) = obj(value) else {
        return Value::Object(doc);
    };
    if let Some(base) = obj(value.get("baseFee")) {
        let amount = if is_non_negative_number(base.get("amount")) {
            base["amount"].clone()
        } else {
            json!(0)
        };
        let currency = base
            .get("currency")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
            .unwrap_or("BDT");
        doc.insert(
            "baseFee".into(),
            json!({ "amount": amount, "currency": currency }),
        );
    }
    if let Some(cycle) = value.get("billingCycle").and_then(Value::as_str)
        && BILLING_CYCLES.contains(&cycle)
    {
        doc.insert("billingCycle".into(), json!(cycle));
    }
    if let Some(n) = int_of(value.get("freeMonths"))
        && n > 0
    {
        doc.insert("freeMonths".into(), json!(n));
    }
    if let Some(m) = obj(value.get("metering")) {
        doc.insert("metering".into(), parse_metering(m, true));
    }
    if let Some(items) = value.get("featurePrices").and_then(Value::as_array) {
        let kept: Vec<Value> = items
            .iter()
            .filter(|e| {
                obj(Some(e)).is_some_and(|o| {
                    o.get("featureKey").and_then(Value::as_str).is_some()
                        && is_non_negative_number(o.get("amount"))
                        && o.get("period")
                            .and_then(Value::as_str)
                            .is_some_and(|p| FEATURE_PRICE_PERIODS.contains(&p))
                })
            })
            .cloned()
            .collect();
        if !kept.is_empty() {
            doc.insert("featurePrices".into(), Value::Array(kept));
        }
    }
    if let Some(items) = value.get("meters").and_then(Value::as_array) {
        let kept: Vec<Value> = items
            .iter()
            .filter_map(|e| {
                let o = obj(Some(e))?;
                let metric = o.get("metric").and_then(Value::as_str)?;
                if !METER_KEYS.contains(&metric) || !is_non_negative_number(o.get("ratePerUnit")) {
                    return None;
                }
                Some(parse_metering(o, false))
            })
            .collect();
        if !kept.is_empty() {
            doc.insert("meters".into(), Value::Array(kept));
        }
    }
    if let Some(items) = value.get("oneTimeFees").and_then(Value::as_array) {
        let kept: Vec<Value> = items
            .iter()
            .filter(|e| {
                obj(Some(e)).is_some_and(|o| {
                    o.get("key").and_then(Value::as_str).is_some()
                        && o.get("label").and_then(Value::as_str).is_some()
                        && is_non_negative_number(o.get("amount"))
                        && obj(o.get("effect")).is_some()
                })
            })
            .cloned()
            .collect();
        doc.insert("oneTimeFees".into(), Value::Array(kept));
    }
    if let Some(over) = obj(value.get("overLimit")) {
        let kept: Map<String, Value> = over
            .iter()
            .filter(|(_, v)| matches!(v.as_str(), Some("block" | "charge")))
            .map(|(k, v)| (k.clone(), v.clone()))
            .collect();
        if !kept.is_empty() {
            doc.insert("overLimit".into(), Value::Object(kept));
        }
    }
    if let Some(b) = obj(value.get("blocking")) {
        let mode = b
            .get("mode")
            .and_then(Value::as_str)
            .filter(|m| BLOCKING_MODES.contains(m))
            .unwrap_or("grace_then_block");
        let areas: Vec<Value> = b
            .get("blockedAreas")
            .and_then(Value::as_array)
            .map(|items| {
                items
                    .iter()
                    .filter(|a| {
                        a.as_str().is_some_and(|s| {
                            BLOCKING_AREAS.contains(&s)
                                && s != "orders"
                                && s != "storefront_checkout"
                        })
                    })
                    .cloned()
                    .collect()
            })
            .unwrap_or_default();
        let mut blocking = json!({ "mode": mode, "blockedAreas": areas });
        if let Some(n) = int_of(b.get("posGraceOrders"))
            && n >= 0
        {
            blocking["posGraceOrders"] = json!(n);
        }
        doc.insert("blocking".into(), blocking);
    }
    if let Some(items) = value.get("pricedLimits").and_then(Value::as_array) {
        let kept: Vec<Value> = items
            .iter()
            .filter(|e| {
                obj(Some(e)).is_some_and(|o| {
                    o.get("limitKey")
                        .and_then(Value::as_str)
                        .is_some_and(is_limit_key)
                        && int_of(o.get("included")).is_some_and(|n| n >= 0)
                        && is_non_negative_number(o.get("unitPrice"))
                })
            })
            .cloned()
            .collect();
        if !kept.is_empty() {
            doc.insert("pricedLimits".into(), Value::Array(kept));
        }
    }
    Value::Object(doc)
}

fn parse_metering(m: &Map<String, Value>, verbatim_metric: bool) -> Value {
    let metric = match m.get("metric") {
        Some(Value::String(s)) => s.clone(),
        Some(other) if verbatim_metric => match other {
            Value::Number(n) => n.to_string(),
            Value::Bool(b) => b.to_string(),
            Value::Null => "null".to_string(),
            _ => "[object Object]".to_string(),
        },
        _ => "undefined".to_string(),
    };
    let included = int_of(m.get("included")).filter(|n| *n >= 0).unwrap_or(0);
    let rate = if is_non_negative_number(m.get("ratePerUnit")) {
        m["ratePerUnit"].clone()
    } else {
        json!(0)
    };
    let minimum = if is_non_negative_number(m.get("minimumMonthly")) {
        m["minimumMonthly"].clone()
    } else {
        Value::Null
    };
    let mut out = json!({
        "metric": metric, "included": included,
        "ratePerUnit": rate, "minimumMonthly": minimum,
    });
    if let Some(w) = m.get("window").and_then(Value::as_str)
        && METER_WINDOWS.contains(&w)
    {
        out["window"] = json!(w);
    }
    out
}

/// Node resolveVersionPricing: absent baseFee falls back to price.
pub(crate) fn resolve_version_pricing(version: &Value) -> Value {
    let mut doc = parse_pricing(version.get("pricing"));
    if doc.get("baseFee").is_none() {
        let price = decimal_of(&decimal_to_number(version.get("price")))
            .filter(|d| *d >= Decimal::ZERO)
            .unwrap_or(Decimal::ZERO);
        let currency = version
            .get("currency")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
            .unwrap_or("BDT");
        doc["baseFee"] = json!({
            "amount": Number::from_str(&price.normalize().to_string())
                .map(Value::Number).unwrap_or(json!(0)),
            "currency": currency,
        });
    }
    doc
}

pub(super) fn billing_cycle_to_interval(cycle: &str) -> (&'static str, Option<i64>) {
    match cycle {
        "WEEKLY_7D" => ("CUSTOM", Some(7)),
        "YEARLY" => ("YEARLY", None),
        _ => ("MONTHLY", None),
    }
}
pub(super) fn interval_to_billing_cycle(interval: &str, days: Option<i64>) -> &'static str {
    if interval == "YEARLY" {
        "YEARLY"
    } else if interval == "CUSTOM" && days == Some(7) {
        "WEEKLY_7D"
    } else {
        "MONTHLY"
    }
}

/// Node buildPricingDocument.
pub(super) fn build_pricing(
    input: Option<&Value>,
    price: Decimal,
    currency: &str,
    interval: &str,
    interval_days: Option<i64>,
) -> Value {
    let input = obj(input);
    let mut doc = Map::new();
    doc.insert("pricingVersion".into(), json!(1));
    let amount = input
        .and_then(|i| obj(i.get("baseFee")))
        .and_then(|b| b.get("amount"))
        .cloned()
        .unwrap_or_else(|| {
            Number::from_str(&price.normalize().to_string())
                .map(Value::Number)
                .unwrap_or(json!(0))
        });
    let fee_currency = input
        .and_then(|i| obj(i.get("baseFee")))
        .and_then(|b| b.get("currency"))
        .cloned()
        .unwrap_or_else(|| json!(currency));
    doc.insert(
        "baseFee".into(),
        json!({ "amount": amount, "currency": fee_currency }),
    );
    let cycle = input
        .and_then(|i| i.get("billingCycle"))
        .cloned()
        .unwrap_or_else(|| json!(interval_to_billing_cycle(interval, interval_days)));
    doc.insert("billingCycle".into(), cycle);
    if let Some(i) = input {
        if let Some(v) = i.get("freeMonths")
            && v.as_i64().is_some_and(|n| n != 0)
        {
            doc.insert("freeMonths".into(), v.clone());
        }
        if let Some(v) = i.get("metering") {
            doc.insert("metering".into(), v.clone());
        }
        for key in ["oneTimeFees", "pricedLimits", "featurePrices", "meters"] {
            if let Some(v) = i.get(key)
                && v.as_array().is_some_and(|a| !a.is_empty())
            {
                doc.insert(key.into(), v.clone());
            }
        }
        if let Some(v) = i.get("overLimit")
            && v.as_object().is_some_and(|o| !o.is_empty())
        {
            doc.insert("overLimit".into(), v.clone());
        }
        if let Some(v) = i.get("blocking") {
            doc.insert("blocking".into(), v.clone());
        }
    }
    Value::Object(doc)
}

/// Node normalizeVersionPrice on a version JSON row.
pub(super) fn normalize_version(mut version: Value) -> Value {
    let price = decimal_to_number(version.get("price"));
    let pricing = parse_pricing(version.get("pricing"));
    if let Value::Object(map) = &mut version {
        map.insert("price".into(), price);
        map.insert("pricing".into(), pricing);
        // Frontend maps/keys these directly: never null.
        if !matches!(map.get("features"), Some(Value::Array(_))) {
            map.insert("features".into(), Value::Array(Vec::new()));
        }
        if !matches!(map.get("limits"), Some(Value::Object(_))) {
            map.insert("limits".into(), Value::Object(Map::new()));
        }
    }
    version
}

/// Node normalizePlanPrices (versions only; caller adds current).
pub(super) fn normalize_plan(mut plan: Value) -> Value {
    if let Some(versions) = plan.get_mut("versions").and_then(Value::as_array_mut) {
        for v in versions.iter_mut() {
            *v = normalize_version(v.clone());
        }
    }
    plan
}

/// Metering rate of a pricing doc (exact Decimal), if present.
pub(super) fn metering_rate(doc: &Value) -> Option<Decimal> {
    doc.get("metering")
        .and_then(|m| m.get("ratePerUnit"))
        .and_then(decimal_of)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parse_and_build() {
        assert_eq!(parse_pricing(None), json!({"pricingVersion": 1}));
        let doc = parse_pricing(Some(&json!({
            "baseFee": {"amount": -1}, "bogus": 1,
            "blocking": {"blockedAreas": ["orders", "pos"]}
        })));
        assert_eq!(doc["baseFee"], json!({"amount": 0, "currency": "BDT"}));
        assert_eq!(doc["blocking"]["blockedAreas"], json!(["pos"]));
        assert!(doc.get("bogus").is_none());
        let built = build_pricing(None, Decimal::from(1500), "BDT", "CUSTOM", Some(7));
        assert_eq!(built["billingCycle"], "WEEKLY_7D");
        assert_eq!(money_text(Decimal::new(1005, 3)), "1.01");
    }
}
