//! Product customization definition/selection pricing — pure port of
//! Node customization.service.ts. Client prices ignored; snapshot
//! freezes labels/deltas. Money Decimal exact, HALF_UP 2dp.

use std::collections::{HashMap, HashSet};

use rust_decimal::Decimal;
use serde_json::{Value, json};

use super::rules::round_money;

pub const PRODUCT_CUSTOMIZATION_FEATURE: &str = "product-customization";
const DEFAULT_TEXT_MAX_LENGTH: i64 = 200;

pub struct ResolvedCustomization {
    pub snapshot: Option<Value>,
    pub addon_amount: Decimal,
    pub addon_cost_amount: Decimal,
}

fn record(v: &Value) -> Option<&serde_json::Map<String, Value>> {
    v.as_object()
}
fn trimmed(v: Option<&Value>) -> String {
    v.and_then(Value::as_str).unwrap_or_default().trim().into()
}
fn delta(v: Option<&Value>, what: &str) -> Result<Decimal, String> {
    let n = match v {
        None | Some(Value::Null) => Decimal::ZERO,
        Some(Value::Number(n)) => n.to_string().parse().unwrap_or(Decimal::from(-1)),
        Some(Value::String(s)) => s.parse().unwrap_or(Decimal::from(-1)),
        _ => Decimal::from(-1),
    };
    if n < Decimal::ZERO {
        return Err(format!("{what} must be a number ≥ 0"));
    }
    Ok(round_money(n))
}
fn dec_json(v: Decimal) -> Value {
    v.to_string().parse().unwrap_or(json!(0))
}

struct OptionDef {
    key: String,
    label: String,
    price: Decimal,
    cost: Decimal,
    kind: String,
}
struct GroupDef {
    key: String,
    label: String,
    kind: String,
    max_length: i64,
    price: Decimal,
    cost: Decimal,
    options: Vec<OptionDef>,
}

fn parse_definition(raw: Option<&Value>, product: &str) -> Result<Vec<GroupDef>, String> {
    let Some(raw) = raw.filter(|v| !v.is_null()) else {
        return Ok(vec![]);
    };
    let Some(groups) = raw.as_array() else {
        return Err(format!(
            "Customizations for {product} must be an array of groups"
        ));
    };
    let mut seen = HashSet::new();
    let mut out = Vec::new();
    for (gi, g) in groups.iter().enumerate() {
        let Some(g) = record(g) else {
            return Err(format!("Customization group #{} is malformed", gi + 1));
        };
        let key = trimmed(g.get("key"));
        let label = trimmed(g.get("label"));
        if key.is_empty() || label.is_empty() {
            return Err(format!(
                "Customization group #{} needs a key and a label",
                gi + 1
            ));
        }
        if !seen.insert(key.clone()) {
            return Err(format!("Duplicate customization group key \"{key}\""));
        }
        let kind = trimmed(g.get("type"));
        if !["single", "multi", "text"].contains(&kind.as_str()) {
            return Err(format!(
                "Customization group \"{key}\" has an invalid type (single | multi | text)"
            ));
        }
        if kind == "text" {
            let max = match g.get("maxLength") {
                None | Some(Value::Null) => DEFAULT_TEXT_MAX_LENGTH,
                Some(v) => v.as_i64().unwrap_or(0),
            };
            if !(1..=1000).contains(&max) {
                return Err(format!(
                    "Text group \"{key}\" maxLength must be an integer between 1 and 1000"
                ));
            }
            out.push(GroupDef {
                price: delta(g.get("priceDelta"), &format!("Text group \"{key}\" price"))?,
                cost: delta(g.get("costDelta"), &format!("Text group \"{key}\" cost"))?,
                key,
                label,
                kind,
                max_length: max,
                options: vec![],
            });
            continue;
        }
        let Some(options) = g
            .get("options")
            .and_then(Value::as_array)
            .filter(|o| !o.is_empty())
        else {
            return Err(format!(
                "Customization group \"{key}\" needs at least one option"
            ));
        };
        let mut seen_o = HashSet::new();
        let mut opts = Vec::new();
        for (oi, o) in options.iter().enumerate() {
            let Some(o) = record(o) else {
                return Err(format!(
                    "Option #{} of group \"{key}\" is malformed",
                    oi + 1
                ));
            };
            let okey = trimmed(o.get("key"));
            let olabel = trimmed(o.get("label"));
            if okey.is_empty() || olabel.is_empty() {
                return Err(format!(
                    "Option #{} of group \"{key}\" needs a key and a label",
                    oi + 1
                ));
            }
            if !seen_o.insert(okey.clone()) {
                return Err(format!(
                    "Duplicate option key \"{okey}\" in group \"{key}\""
                ));
            }
            let pricing = match o.get("pricingKind") {
                None | Some(Value::Null) => "per_unit".to_string(),
                Some(v) => trimmed(Some(v)),
            };
            if !["per_unit", "per_line"].contains(&pricing.as_str()) {
                return Err(format!(
                    "Option \"{okey}\" pricingKind must be per_unit or per_line"
                ));
            }
            opts.push(OptionDef {
                price: delta(o.get("priceDelta"), &format!("Option \"{okey}\" price"))?,
                cost: delta(o.get("costDelta"), &format!("Option \"{okey}\" cost"))?,
                key: okey,
                label: olabel,
                kind: pricing,
            });
        }
        out.push(GroupDef {
            key,
            label,
            kind,
            max_length: DEFAULT_TEXT_MAX_LENGTH,
            price: Decimal::ZERO,
            cost: Decimal::ZERO,
            options: opts,
        });
    }
    Ok(out)
}

pub fn resolve_customization(
    definition: Option<&Value>,
    selection: &Value,
    quantity: i64,
    product_name: &str,
) -> Result<ResolvedCustomization, String> {
    let groups = parse_definition(definition, product_name)?;
    let Some(sel_groups) = record(selection)
        .and_then(|s| s.get("groups"))
        .and_then(Value::as_array)
    else {
        return Err(format!(
            "Customization selection for {product_name} is malformed"
        ));
    };
    if groups.is_empty() {
        return Err(format!(
            "Product \"{product_name}\" does not offer customization"
        ));
    }
    let mut answers: HashMap<String, (Vec<String>, Option<String>)> = HashMap::new();
    for entry in sel_groups {
        let Some(entry) = record(entry) else {
            return Err(format!(
                "Customization selection for {product_name} has a malformed group"
            ));
        };
        let Some(key) = entry.get("key").and_then(Value::as_str) else {
            return Err(format!(
                "Customization selection for {product_name} has a malformed group"
            ));
        };
        if answers.contains_key(key) {
            return Err(format!("Customization group \"{key}\" was answered twice"));
        }
        let keys = entry
            .get("optionKeys")
            .and_then(Value::as_array)
            .map(|a| {
                a.iter()
                    .map(|v| match v {
                        Value::String(s) => s.clone(),
                        other => other.to_string(),
                    })
                    .collect()
            })
            .unwrap_or_default();
        answers.insert(
            key.into(),
            (
                keys,
                entry.get("text").and_then(Value::as_str).map(String::from),
            ),
        );
    }
    for key in answers.keys() {
        if !groups.iter().any(|g| &g.key == key) {
            return Err(format!(
                "Unknown customization group \"{key}\" for {product_name}"
            ));
        }
    }
    let mut snapshot_groups = Vec::new();
    let (mut addon, mut addon_cost) = (Decimal::ZERO, Decimal::ZERO);
    for group in &groups {
        let answer = answers.get(&group.key);
        if group.kind == "text" {
            let text = answer
                .and_then(|a| a.1.as_deref())
                .unwrap_or_default()
                .trim()
                .to_string();
            if text.is_empty() {
                continue;
            }
            if text.chars().count() as i64 > group.max_length {
                return Err(format!(
                    "\"{}\" accepts at most {} characters",
                    group.label, group.max_length
                ));
            }
            addon += group.price;
            addon_cost += group.cost;
            snapshot_groups.push(json!({
                "key": group.key, "label": group.label, "type": "text",
                "options": [], "text": text,
                "priceDelta": dec_json(group.price),
                "costDelta": dec_json(group.cost),
            }));
            continue;
        }
        let mut keys: Vec<String> = Vec::new();
        for k in answer.map(|a| &a.0).into_iter().flatten() {
            if !keys.contains(k) {
                keys.push(k.clone());
            }
        }
        if keys.is_empty() {
            continue;
        }
        if group.kind == "single" && keys.len() > 1 {
            return Err(format!("\"{}\" allows only one choice", group.label));
        }
        let mut resolved = Vec::new();
        for k in &keys {
            let Some(opt) = group.options.iter().find(|o| &o.key == k) else {
                return Err(format!(
                    "Unknown option \"{k}\" in \"{}\" for {product_name}",
                    group.label
                ));
            };
            let factor = if opt.kind == "per_unit" {
                Decimal::from(quantity)
            } else {
                Decimal::ONE
            };
            addon += opt.price * factor;
            addon_cost += opt.cost * factor;
            resolved.push(json!({
                "key": opt.key, "label": opt.label,
                "priceDelta": dec_json(opt.price),
                "costDelta": dec_json(opt.cost),
                "pricingKind": opt.kind,
            }));
        }
        snapshot_groups.push(json!({
            "key": group.key, "label": group.label, "type": group.kind,
            "options": resolved,
        }));
    }
    if snapshot_groups.is_empty() {
        return Ok(ResolvedCustomization {
            snapshot: None,
            addon_amount: Decimal::ZERO,
            addon_cost_amount: Decimal::ZERO,
        });
    }
    Ok(ResolvedCustomization {
        snapshot: Some(json!({ "groups": snapshot_groups })),
        addon_amount: round_money(addon),
        addon_cost_amount: round_money(addon_cost),
    })
}

#[cfg(test)]
#[allow(clippy::expect_used, clippy::panic, clippy::unwrap_used)]
mod tests {
    use super::*;

    #[test]
    fn per_unit_and_per_line_and_text() {
        let definition = json!([
            {"key":"wrap","label":"Wrap","type":"single","required":false,
             "options":[{"key":"gift","label":"Gift","priceDelta":50,"costDelta":20,"pricingKind":"per_line"}]},
            {"key":"extra","label":"Extra","type":"multi","required":false,
             "options":[{"key":"ribbon","label":"Ribbon","priceDelta":10.5,"costDelta":4,"pricingKind":"per_unit"}]},
            {"key":"note","label":"Note","type":"text","required":false,"maxLength":20,"priceDelta":30,"costDelta":5}
        ]);
        let selection = json!({"groups":[
            {"key":"wrap","optionKeys":["gift"]},
            {"key":"extra","optionKeys":["ribbon","ribbon"]},
            {"key":"note","text":"  Eid Mubarak "}
        ]});
        let r = resolve_customization(Some(&definition), &selection, 3, "Panjabi")
            .unwrap_or_else(|e| panic!("{e}"));
        assert_eq!(r.addon_amount, Decimal::new(11150, 2));
        assert_eq!(r.addon_cost_amount, Decimal::new(3700, 2));
        assert!(r.snapshot.is_some());
    }

    #[test]
    fn unknown_and_single_guards() {
        let definition = json!([{"key":"a","label":"A","type":"single","options":[
            {"key":"x","label":"X","priceDelta":1,"costDelta":0},
            {"key":"y","label":"Y","priceDelta":2,"costDelta":0}]}]);
        let bad = json!({"groups":[{"key":"a","optionKeys":["x","y"]}]});
        assert!(resolve_customization(Some(&definition), &bad, 1, "P").is_err());
        let bad2 = json!({"groups":[{"key":"z","optionKeys":[]}]});
        assert!(resolve_customization(Some(&definition), &bad2, 1, "P").is_err());
        let empty = json!({"groups":[]});
        let r = resolve_customization(Some(&definition), &empty, 1, "P")
            .unwrap_or_else(|e| panic!("{e}"));
        assert!(r.snapshot.is_none());
    }
}
