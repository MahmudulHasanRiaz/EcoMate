//! Strict pricing validation (Node validatePricingDocument +
//! validateOneTimeFeeEffect), exact error strings/order.

use std::collections::HashSet;

use serde_json::{Map, Value};

use super::pricing::{
    BILLING_CYCLES, BLOCKING_AREAS, BLOCKING_MODES, FEATURE_PRICE_PERIODS, LIMIT_KEYS, METER_KEYS,
    METER_WINDOWS, int_of, is_integer, is_limit_key, is_non_negative_number, unknown_feature_keys,
};

fn obj(v: Option<&Value>) -> Option<&Map<String, Value>> {
    v.and_then(Value::as_object)
}
fn unknown_keys(errors: &mut Vec<String>, map: &Map<String, Value>, allowed: &[&str], at: &str) {
    for key in map.keys() {
        if !allowed.contains(&key.as_str()) {
            errors.push(format!("{at}: unknown key \"{key}\""));
        }
    }
}
fn js_string(v: Option<&Value>) -> String {
    match v {
        Some(Value::String(s)) => s.clone(),
        Some(Value::Number(n)) => n.to_string(),
        Some(Value::Bool(b)) => b.to_string(),
        Some(Value::Null) => "null".to_string(),
        Some(Value::Array(_)) => "array".to_string(),
        Some(Value::Object(_)) => "[object Object]".to_string(),
        None => "undefined".to_string(),
    }
}

fn validate_metering(
    errors: &mut Vec<String>,
    m: &Map<String, Value>,
    at: &str,
    dup: bool,
    seen: &mut HashSet<String>,
) {
    unknown_keys(
        errors,
        m,
        &[
            "metric",
            "included",
            "ratePerUnit",
            "minimumMonthly",
            "window",
        ],
        at,
    );
    let metric = m.get("metric").and_then(Value::as_str);
    if !metric.is_some_and(|s| METER_KEYS.contains(&s)) {
        errors.push(format!(
            "{at}.metric must be one of {}",
            METER_KEYS.join(", ")
        ));
    } else if dup {
        let metric = metric.unwrap_or_default();
        if seen.contains(metric) {
            errors.push(format!("{at}.metric \"{metric}\" is duplicated"));
        } else {
            seen.insert(metric.to_string());
        }
    }
    if m.contains_key("included")
        && !(is_integer(m.get("included")) && int_of(m.get("included")).is_some_and(|n| n >= 0))
    {
        errors.push(format!("{at}.included must be a non-negative integer"));
    }
    if !is_non_negative_number(m.get("ratePerUnit")) {
        errors.push(format!("{at}.ratePerUnit must be a non-negative number"));
    }
    if let Some(v) = m.get("minimumMonthly")
        && !v.is_null()
        && !is_non_negative_number(Some(v))
    {
        errors.push(format!(
            "{at}.minimumMonthly must be a non-negative number or null"
        ));
    }
    if m.contains_key("window")
        && !m
            .get("window")
            .and_then(Value::as_str)
            .is_some_and(|w| METER_WINDOWS.contains(&w))
    {
        errors.push(format!(
            "{at}.window must be one of {}",
            METER_WINDOWS.join(", ")
        ));
    }
}

fn validate_effect(effect: Option<&Value>, at: &str) -> Vec<String> {
    let mut errors = Vec::new();
    let Some(effect) = obj(effect) else {
        return vec![format!("{at} must be an object")];
    };
    match effect.get("type").and_then(Value::as_str) {
        Some("setup") => unknown_keys(&mut errors, effect, &["type"], at),
        Some("limit_increase") => {
            unknown_keys(&mut errors, effect, &["type", "limits"], at);
            match obj(effect.get("limits")) {
                Some(limits) if !limits.is_empty() => {
                    for (key, delta) in limits {
                        if !is_limit_key(key) {
                            errors.push(format!("{at}.limits: unknown limit key \"{key}\""));
                        }
                        if !(is_integer(Some(delta)) && int_of(Some(delta)).is_some_and(|n| n > 0))
                        {
                            errors.push(format!("{at}.limits.{key} must be a positive integer"));
                        }
                    }
                }
                _ => errors.push(format!("{at}.limits must be a non-empty object")),
            }
        }
        Some("rate_tier") => {
            unknown_keys(&mut errors, effect, &["type", "perOrderRate"], at);
            if !is_non_negative_number(effect.get("perOrderRate")) {
                errors.push(format!("{at}.perOrderRate must be a non-negative number"));
            }
        }
        Some("feature_unlock") => {
            unknown_keys(&mut errors, effect, &["type", "features"], at);
            let features = effect.get("features").and_then(Value::as_array);
            let valid = features.is_some_and(|items| {
                !items.is_empty()
                    && items
                        .iter()
                        .all(|f| f.as_str().is_some_and(|s| !s.is_empty()))
            });
            if !valid {
                errors.push(format!(
                    "{at}.features must be a non-empty array of strings"
                ));
            } else if let Some(items) = features {
                let keys: Vec<String> = items
                    .iter()
                    .filter_map(|f| f.as_str().map(str::to_string))
                    .collect();
                // unknown_feature_keys exempts '*' (plan features
                // may carry it); an unlock grant may not.
                let mut unknown = unknown_feature_keys(&keys);
                if keys.iter().any(|k| k == "*") {
                    unknown.push("*".to_string());
                }
                if !unknown.is_empty() {
                    errors.push(format!(
                        "{at}.features contains unknown feature key(s): {}",
                        unknown.join(", ")
                    ));
                }
            }
        }
        _ => errors.push(format!(
            "{at}.type must be one of setup, limit_increase, rate_tier, feature_unlock"
        )),
    }
    errors
}

/// Node validatePricingDocument.
pub(super) fn validate_pricing(value: &Value) -> Vec<String> {
    let mut errors = Vec::new();
    let Some(value) = value.as_object() else {
        return vec!["pricing must be an object".to_string()];
    };
    unknown_keys(
        &mut errors,
        value,
        &[
            "pricingVersion",
            "baseFee",
            "billingCycle",
            "freeMonths",
            "metering",
            "oneTimeFees",
            "overLimit",
            "blocking",
            "pricedLimits",
            "featurePrices",
            "meters",
        ],
        "pricing",
    );
    if value.contains_key("pricingVersion")
        && value.get("pricingVersion").and_then(Value::as_i64) != Some(1)
    {
        errors.push("pricing.pricingVersion must be 1".to_string());
    }
    if let Some(base) = value.get("baseFee") {
        match base.as_object() {
            None => errors.push("pricing.baseFee must be an object".to_string()),
            Some(base) => {
                unknown_keys(
                    &mut errors,
                    base,
                    &["amount", "currency"],
                    "pricing.baseFee",
                );
                if !is_non_negative_number(base.get("amount")) {
                    errors.push("pricing.baseFee.amount must be a non-negative number".to_string());
                }
                if base.contains_key("currency")
                    && !base
                        .get("currency")
                        .and_then(Value::as_str)
                        .is_some_and(|s| !s.is_empty())
                {
                    errors.push("pricing.baseFee.currency must be a non-empty string".to_string());
                }
            }
        }
    }
    if value.contains_key("billingCycle")
        && !value
            .get("billingCycle")
            .and_then(Value::as_str)
            .is_some_and(|c| BILLING_CYCLES.contains(&c))
    {
        errors.push(format!(
            "pricing.billingCycle must be one of {}",
            BILLING_CYCLES.join(", ")
        ));
    }
    if value.contains_key("freeMonths")
        && !int_of(value.get("freeMonths")).is_some_and(|n| (0..=120).contains(&n))
    {
        errors.push("pricing.freeMonths must be an integer between 0 and 120".to_string());
    }
    if let Some(metering) = value.get("metering") {
        match metering.as_object() {
            None => errors.push("pricing.metering must be an object".to_string()),
            Some(m) => {
                let mut seen = HashSet::new();
                validate_metering(&mut errors, m, "pricing.metering", false, &mut seen);
            }
        }
    }
    if let Some(fees) = value.get("oneTimeFees") {
        match fees.as_array() {
            None => errors.push("pricing.oneTimeFees must be an array".to_string()),
            Some(fees) => {
                let mut seen = HashSet::new();
                for (index, fee) in fees.iter().enumerate() {
                    let at = format!("pricing.oneTimeFees[{index}]");
                    let Some(fee) = fee.as_object() else {
                        errors.push(format!("{at} must be an object"));
                        continue;
                    };
                    unknown_keys(&mut errors, fee, &["key", "label", "amount", "effect"], &at);
                    match fee.get("key").and_then(Value::as_str) {
                        Some(k) if !k.is_empty() => {
                            if seen.contains(k) {
                                errors.push(format!("{at}.key \"{k}\" is duplicated"));
                            } else {
                                seen.insert(k.to_string());
                            }
                        }
                        _ => errors.push(format!("{at}.key must be a non-empty string")),
                    }
                    if !fee
                        .get("label")
                        .and_then(Value::as_str)
                        .is_some_and(|s| !s.trim().is_empty())
                    {
                        errors.push(format!("{at}.label must be a non-empty string"));
                    }
                    if !is_non_negative_number(fee.get("amount")) {
                        errors.push(format!("{at}.amount must be a non-negative number"));
                    }
                    errors.extend(validate_effect(fee.get("effect"), &format!("{at}.effect")));
                }
            }
        }
    }
    if let Some(over) = value.get("overLimit") {
        match over.as_object() {
            None => errors.push("pricing.overLimit must be an object".to_string()),
            Some(over) => {
                for (key, behaviour) in over {
                    if !is_limit_key(key) {
                        errors.push(format!(
                            "pricing.overLimit: unknown metric \"{key}\" (known: {})",
                            LIMIT_KEYS.join(", ")
                        ));
                    }
                    if !matches!(behaviour.as_str(), Some("block" | "charge")) {
                        errors.push(format!(
                            "pricing.overLimit.{key} must be \"block\" or \"charge\""
                        ));
                    }
                }
            }
        }
    }
    if let Some(blocking) = value.get("blocking") {
        match blocking.as_object() {
            None => errors.push("pricing.blocking must be an object".to_string()),
            Some(b) => {
                unknown_keys(
                    &mut errors,
                    b,
                    &["mode", "blockedAreas", "posGraceOrders"],
                    "pricing.blocking",
                );
                if b.contains_key("mode")
                    && !b
                        .get("mode")
                        .and_then(Value::as_str)
                        .is_some_and(|m| BLOCKING_MODES.contains(&m))
                {
                    errors.push(format!(
                        "pricing.blocking.mode must be one of {}",
                        BLOCKING_MODES.join(", ")
                    ));
                }
                if let Some(areas) = b.get("blockedAreas") {
                    match areas.as_array() {
                        None => errors
                            .push("pricing.blocking.blockedAreas must be an array".to_string()),
                        Some(areas) => {
                            for area in areas {
                                match area.as_str() {
                                    Some(a) if BLOCKING_AREAS.contains(&a) => {
                                        if a == "orders" || a == "storefront_checkout" {
                                            errors.push(format!(
                                                "pricing.blocking.blockedAreas: \"{a}\" can never be a blocked area (R-4 — order intake and EcoMate Website serving are never blocked)"
                                            ));
                                        }
                                    }
                                    _ => errors.push(format!(
                                        "pricing.blocking.blockedAreas: unknown area \"{}\"",
                                        js_string(Some(area))
                                    )),
                                }
                            }
                        }
                    }
                }
                if b.contains_key("posGraceOrders")
                    && !int_of(b.get("posGraceOrders")).is_some_and(|n| (0..=10000).contains(&n))
                {
                    errors.push(
                        "pricing.blocking.posGraceOrders must be an integer between 0 and 10000"
                            .to_string(),
                    );
                }
            }
        }
    }
    if let Some(items) = value.get("pricedLimits") {
        match items.as_array() {
            None => errors.push("pricing.pricedLimits must be an array".to_string()),
            Some(items) => {
                let mut seen = HashSet::new();
                for (index, entry) in items.iter().enumerate() {
                    let at = format!("pricing.pricedLimits[{index}]");
                    let Some(entry) = entry.as_object() else {
                        errors.push(format!("{at} must be an object"));
                        continue;
                    };
                    unknown_keys(
                        &mut errors,
                        entry,
                        &["limitKey", "included", "unitPrice"],
                        &at,
                    );
                    match entry.get("limitKey").and_then(Value::as_str) {
                        Some(k) if is_limit_key(k) => {
                            if seen.contains(k) {
                                errors.push(format!("{at}.limitKey \"{k}\" is duplicated"));
                            } else {
                                seen.insert(k.to_string());
                            }
                        }
                        _ => errors.push(format!(
                            "{at}.limitKey must be one of {}",
                            LIMIT_KEYS.join(", ")
                        )),
                    }
                    if entry.contains_key("included")
                        && !int_of(entry.get("included")).is_some_and(|n| n >= 0)
                    {
                        errors.push(format!("{at}.included must be a non-negative integer"));
                    }
                    if !is_non_negative_number(entry.get("unitPrice")) {
                        errors.push(format!("{at}.unitPrice must be a non-negative number"));
                    }
                }
            }
        }
    }
    if let Some(items) = value.get("featurePrices") {
        match items.as_array() {
            None => errors.push("pricing.featurePrices must be an array".to_string()),
            Some(items) => {
                let mut seen = HashSet::new();
                for (index, entry) in items.iter().enumerate() {
                    let at = format!("pricing.featurePrices[{index}]");
                    let Some(entry) = entry.as_object() else {
                        errors.push(format!("{at} must be an object"));
                        continue;
                    };
                    unknown_keys(
                        &mut errors,
                        entry,
                        &["featureKey", "amount", "period", "periodDays", "included"],
                        &at,
                    );
                    match entry.get("featureKey").and_then(Value::as_str) {
                        Some(k) if !k.is_empty() => {
                            if k == "*" || !unknown_feature_keys(&[k.to_string()]).is_empty() {
                                errors.push(format!(
                                    "{at}.featureKey \"{k}\" is not a known feature"
                                ));
                            } else if seen.contains(k) {
                                errors.push(format!("{at}.featureKey \"{k}\" is duplicated"));
                            } else {
                                seen.insert(k.to_string());
                            }
                        }
                        _ => errors.push(format!("{at}.featureKey must be a non-empty string")),
                    }
                    if !is_non_negative_number(entry.get("amount")) {
                        errors.push(format!("{at}.amount must be a non-negative number"));
                    }
                    if !entry
                        .get("period")
                        .and_then(Value::as_str)
                        .is_some_and(|p| FEATURE_PRICE_PERIODS.contains(&p))
                    {
                        errors.push(format!(
                            "{at}.period must be one of {}",
                            FEATURE_PRICE_PERIODS.join(", ")
                        ));
                    }
                    if entry.get("period").and_then(Value::as_str) == Some("CUSTOM_DAYS")
                        && !int_of(entry.get("periodDays")).is_some_and(|n| (1..=3660).contains(&n))
                    {
                        errors.push(format!(
                            "{at}.periodDays must be an integer between 1 and 3660"
                        ));
                    }
                    if entry.contains_key("included")
                        && entry.get("included").and_then(Value::as_bool).is_none()
                    {
                        errors.push(format!("{at}.included must be a boolean"));
                    }
                }
            }
        }
    }
    if let Some(items) = value.get("meters") {
        match items.as_array() {
            None => errors.push("pricing.meters must be an array".to_string()),
            Some(items) => {
                let mut seen = HashSet::new();
                for (index, entry) in items.iter().enumerate() {
                    let at = format!("pricing.meters[{index}]");
                    match entry.as_object() {
                        None => errors.push(format!("{at} must be an object")),
                        Some(entry) => validate_metering(&mut errors, entry, &at, true, &mut seen),
                    }
                }
            }
        }
    }
    errors
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn validate_exact_messages() {
        assert!(validate_pricing(&json!({"pricingVersion":1})).is_empty());
        let e = validate_pricing(&json!({"bogus":1,"blocking":{"blockedAreas":["orders"]}}));
        assert_eq!(e[0], "pricing: unknown key \"bogus\"");
        assert!(e[1].contains("can never be a blocked area (R-4"));
    }
}
