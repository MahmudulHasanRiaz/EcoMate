//! Features pure rules (Node features.controller.ts + DTOs).
//! API kind vocabulary is `initial` | `add-on`; the DB enum is
//! `INITIAL` | `ADD_ON` ("FeatureKind"). Both spellings are
//! accepted on writes, reads emit the API vocabulary.

use serde_json::Value;

use crate::error::ApiError;
use ecomate_core::error::HttpError;

pub fn bad(m: impl Into<String>) -> ApiError {
    ApiError(HttpError::bad_request(m))
}

/// kind query: only 'initial' | 'add-on' (Node fails loudly).
pub fn validate_kind(kind: Option<&str>) -> Result<(), &'static str> {
    match kind {
        None | Some("initial") | Some("add-on") => Ok(()),
        Some(_) => Err("kind must be 'initial' or 'add-on'"),
    }
}

/// API/DB kind spelling -> DB enum value.
pub fn kind_db(kind: &str) -> Option<&'static str> {
    match kind {
        "initial" | "INITIAL" => Some("INITIAL"),
        "add-on" | "ADD_ON" | "add_on" => Some("ADD_ON"),
        _ => None,
    }
}

/// DB enum value -> API vocabulary.
pub fn kind_api(kind: &str) -> &'static str {
    if kind == "ADD_ON" {
        "add-on"
    } else {
        "initial"
    }
}

/// Slug for a converted add-on: lowercase kebab from the feature
/// key (keys may carry `.`/`:`/`_` separators).
pub fn slugify_key(key: &str) -> String {
    let mut out = String::with_capacity(key.len());
    let mut last_dash = true;
    for c in key.chars() {
        if c.is_ascii_alphanumeric() {
            out.push(c.to_ascii_lowercase());
            last_dash = false;
        } else if !last_dash {
            out.push('-');
            last_dash = true;
        }
    }
    while out.ends_with('-') {
        out.pop();
    }
    if out.is_empty() {
        "feature".to_string()
    } else {
        out
    }
}

fn opt_str(body: &Value, key: &str, max: usize) -> Result<Option<Option<String>>, ApiError> {
    match body.get(key) {
        None => Ok(None),
        Some(Value::Null) => Ok(Some(None)),
        Some(Value::String(s)) => {
            let s = s.trim().to_string();
            if s.chars().count() > max {
                return Err(bad(format!(
                    "{key} must be shorter than or equal to {max} characters"
                )));
            }
            Ok(Some(Some(s)))
        }
        Some(_) => Err(bad(format!("{key} must be a string"))),
    }
}

fn req_nonempty(v: Option<Option<String>>, key: &str) -> Result<Option<String>, ApiError> {
    match v {
        None => Ok(None),
        Some(Some(s)) if !s.is_empty() => Ok(Some(s)),
        Some(_) => Err(bad(format!("{key} should not be empty"))),
    }
}

/// Validated PATCH /api/features/{key} fields (None = untouched).
#[derive(Debug, Default)]
pub struct FeaturePatch {
    pub name: Option<String>,
    pub description: Option<Option<String>>,
    pub category: Option<String>,
    pub dependencies: Option<Vec<String>>,
    pub unit: Option<Option<String>>,
    pub is_active: Option<bool>,
    pub sort_order: Option<i64>,
    pub kind: Option<&'static str>,
    pub scope: Option<Option<String>>,
    pub without_access: Option<Option<String>>,
}

pub fn parse_patch(body: &Value) -> Result<FeaturePatch, ApiError> {
    if !body.is_object() {
        return Err(bad("body must be an object"));
    }
    let dependencies = match body.get("dependencies") {
        None => None,
        Some(Value::Array(items)) => {
            let mut out = Vec::with_capacity(items.len());
            for item in items {
                match item.as_str() {
                    Some(s) if !s.trim().is_empty() && s.len() <= 128 => {
                        out.push(s.trim().to_string());
                    }
                    _ => return Err(bad("each value in dependencies must be a string")),
                }
            }
            Some(out)
        }
        Some(_) => return Err(bad("dependencies must be an array")),
    };
    let is_active = match body.get("isActive") {
        None => None,
        Some(Value::Bool(b)) => Some(*b),
        Some(_) => return Err(bad("isActive must be a boolean value")),
    };
    let sort_order = match body.get("sortOrder") {
        None => None,
        Some(v) => match v.as_i64() {
            Some(n) if (-100_000..=100_000).contains(&n) => Some(n),
            _ => return Err(bad("sortOrder must be an integer number")),
        },
    };
    let kind = match body.get("kind") {
        None => None,
        Some(Value::String(s)) => {
            Some(kind_db(s.trim()).ok_or_else(|| bad("kind must be 'initial' or 'add-on'"))?)
        }
        Some(_) => return Err(bad("kind must be 'initial' or 'add-on'")),
    };
    Ok(FeaturePatch {
        name: req_nonempty(opt_str(body, "name", 200)?, "name")?,
        description: opt_str(body, "description", 2000)?,
        category: req_nonempty(opt_str(body, "category", 100)?, "category")?,
        dependencies,
        unit: opt_str(body, "unit", 50)?,
        is_active,
        sort_order,
        kind,
        scope: opt_str(body, "scope", 100)?,
        without_access: opt_str(body, "withoutAccess", 500)?,
    })
}

/// POST /api/features/bulk-kind body: `{keys, kind}` or
/// `{items: [{key, kind}]}` (both console shapes accepted).
pub fn parse_bulk_kind(body: &Value) -> Result<Vec<(String, &'static str)>, ApiError> {
    let mut out: Vec<(String, &'static str)> = Vec::new();
    if let Some(items) = body.get("items").and_then(Value::as_array) {
        for item in items {
            let key = item
                .get("key")
                .and_then(Value::as_str)
                .filter(|s| !s.trim().is_empty())
                .ok_or_else(|| bad("each item in items must have a key"))?;
            let kind = item
                .get("kind")
                .and_then(Value::as_str)
                .and_then(kind_db)
                .ok_or_else(|| bad("kind must be 'initial' or 'add-on'"))?;
            out.push((key.trim().to_string(), kind));
        }
    } else {
        let kind = body
            .get("kind")
            .and_then(Value::as_str)
            .and_then(kind_db)
            .ok_or_else(|| bad("kind must be 'initial' or 'add-on'"))?;
        let keys = body
            .get("keys")
            .and_then(Value::as_array)
            .ok_or_else(|| bad("keys must be an array"))?;
        for item in keys {
            let key = item
                .as_str()
                .filter(|s| !s.trim().is_empty())
                .ok_or_else(|| bad("each value in keys must be a string"))?;
            out.push((key.trim().to_string(), kind));
        }
    }
    if out.is_empty() {
        return Err(bad("keys should not be empty"));
    }
    if out.len() > 500 {
        return Err(bad("keys must contain no more than 500 elements"));
    }
    out.sort();
    out.dedup();
    Ok(out)
}

/// Validated convert-to-addon body (Node ConvertToAddOnDto +
/// AddOnsService.convertFromFeature): `price` is REQUIRED
/// (never defaulted), and `dryRun` defaults to TRUE — only an
/// explicit `dryRun: false` executes the conversion. The slug
/// is derived from the feature key (`_` -> `-`), never taken
/// from the body.
#[derive(Debug)]
pub struct ConvertDto {
    pub name: Option<String>,
    pub description: Option<Option<String>>,
    /// Exact 2dp money text for storage.
    pub price_text: String,
    /// Price as sent, echoed in the Node envelope.
    pub price: f64,
    pub interval: &'static str,
    pub interval_days: Option<i64>,
    pub dry_run: bool,
}

pub fn parse_convert(body: &Value) -> Result<ConvertDto, ApiError> {
    let owned;
    let body = if body.is_null() {
        owned = serde_json::json!({});
        &owned
    } else {
        body
    };
    if !body.is_object() {
        return Err(bad("body must be an object"));
    }
    // Node @IsNumber() @Min(0) price!: absent/null is a 400,
    // never a silent 0-price conversion.
    let price = match body.get("price") {
        Some(Value::Number(n)) => n
            .as_f64()
            .filter(|v| v.is_finite())
            .ok_or_else(|| bad("price must be a number"))?,
        Some(Value::String(s)) => s
            .trim()
            .parse::<f64>()
            .ok()
            .filter(|v| v.is_finite())
            .ok_or_else(|| bad("price must be a number"))?,
        _ => return Err(bad("price must be a number")),
    };
    if price < 0.0 {
        return Err(bad("price must not be less than 0"));
    }
    if price > 999_999_999.0 {
        return Err(bad("price must not be greater than 999999999"));
    }
    let interval = match body.get("interval").and_then(Value::as_str) {
        None => "MONTHLY",
        Some("MONTHLY") => "MONTHLY",
        Some("YEARLY") => "YEARLY",
        Some("CUSTOM") => "CUSTOM",
        Some("ONE_TIME") => "ONE_TIME",
        Some(_) => {
            return Err(bad(
                "interval must be one of the following values: MONTHLY, YEARLY, CUSTOM, ONE_TIME",
            ));
        }
    };
    let interval_days = match body.get("intervalDays") {
        None | Some(Value::Null) => None,
        Some(v) => match v.as_i64() {
            Some(n) if n >= 1 => Some(n),
            _ => return Err(bad("intervalDays must be a positive integer")),
        },
    };
    // Node: name @MinLength(2) when present.
    let name = match opt_str(body, "name", 200)? {
        Some(Some(name)) if name.chars().count() < 2 => {
            return Err(bad("name must be longer than or equal to 2 characters"));
        }
        other => req_nonempty(other, "name")?,
    };
    let dry_run = match body.get("dryRun") {
        None | Some(Value::Null) => true,
        Some(Value::Bool(b)) => *b,
        Some(_) => return Err(bad("dryRun must be a boolean value")),
    };
    Ok(ConvertDto {
        name,
        description: opt_str(body, "description", 2000)?,
        price_text: crate::rowjson::money_text(price).map_err(bad)?,
        price,
        interval,
        interval_days,
        dry_run,
    })
}

/// Node convert slug: feature key with `_` -> `-` verbatim.
pub fn convert_slug(key: &str) -> String {
    key.replace('_', "-")
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn kind_allowlist() {
        assert!(validate_kind(None).is_ok());
        assert!(validate_kind(Some("add-on")).is_ok());
        assert_eq!(
            validate_kind(Some("bogus")).unwrap_err(),
            "kind must be 'initial' or 'add-on'"
        );
        assert_eq!(kind_db("add-on"), Some("ADD_ON"));
        assert_eq!(kind_api("ADD_ON"), "add-on");
    }

    #[test]
    fn slug_and_bulk_shapes() {
        assert_eq!(slugify_key("pos.advanced_reports"), "pos-advanced-reports");
        let bulk = parse_bulk_kind(&json!({"keys":["b","a"],"kind":"add-on"})).unwrap();
        assert_eq!(bulk, vec![("a".into(), "ADD_ON"), ("b".into(), "ADD_ON")]);
        let items = parse_bulk_kind(&json!({"items":[{"key":"x","kind":"initial"}]})).unwrap();
        assert_eq!(items, vec![("x".into(), "INITIAL")]);
        assert!(parse_bulk_kind(&json!({"keys":[],"kind":"initial"})).is_err());
    }

    #[test]
    fn convert_money_exact() {
        let dto = parse_convert(&json!({"price": 499.5})).unwrap();
        assert_eq!(dto.price_text, "499.50");
        assert_eq!(dto.price, 499.5);
        // Price is required — never a silent 0 conversion.
        assert!(parse_convert(&json!({})).is_err());
        assert!(parse_convert(&json!({"price": null})).is_err());
        assert!(parse_convert(&json!({"price": -1})).is_err());
        // CUSTOM without intervalDays is allowed (Node defaults 30
        // at attach time); a non-positive value is not.
        assert!(parse_convert(&json!({"price": 1, "interval":"CUSTOM"})).is_ok());
        assert!(parse_convert(&json!({"price": 1, "intervalDays": 0})).is_err());
    }

    #[test]
    fn convert_dry_run_defaults_true() {
        // Only explicit dryRun:false executes (Node `!== false`).
        assert!(parse_convert(&json!({"price": 1})).unwrap().dry_run);
        assert!(
            parse_convert(&json!({"price": 1, "dryRun": true}))
                .unwrap()
                .dry_run
        );
        assert!(
            !parse_convert(&json!({"price": 1, "dryRun": false}))
                .unwrap()
                .dry_run
        );
        assert!(parse_convert(&json!({"price": 1, "dryRun": "no"})).is_err());
        assert_eq!(convert_slug("admin_hr_careers"), "admin-hr-careers");
    }
}
