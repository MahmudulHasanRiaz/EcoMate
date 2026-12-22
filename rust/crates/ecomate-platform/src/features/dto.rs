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

/// Validated convert-to-addon body. Price is exact 2dp money text
/// (poisha-exact, never float-stored); absent price = 0.00.
#[derive(Debug)]
pub struct ConvertDto {
    pub slug: Option<String>,
    pub name: Option<String>,
    pub description: Option<Option<String>>,
    pub price_text: String,
    pub currency: String,
    pub interval: &'static str,
    pub interval_days: Option<i64>,
    pub is_public: bool,
    pub metering: Option<Value>,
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
    let price_text = match body.get("price") {
        None | Some(Value::Null) => "0.00".to_string(),
        Some(Value::Number(n)) => {
            let v = n.as_f64().ok_or_else(|| bad("price must be a number"))?;
            if !(0.0..=999_999_999.0).contains(&v) {
                return Err(bad("price must not be less than 0"));
            }
            crate::rowjson::money_text(v).map_err(bad)?
        }
        Some(Value::String(s)) => {
            let v: f64 = s
                .trim()
                .parse()
                .map_err(|_| bad("price must be a number"))?;
            if !(0.0..=999_999_999.0).contains(&v) {
                return Err(bad("price must not be less than 0"));
            }
            crate::rowjson::money_text(v).map_err(bad)?
        }
        Some(_) => return Err(bad("price must be a number")),
    };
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
            Some(n) if (1..=3660).contains(&n) => Some(n),
            _ => return Err(bad("intervalDays must be a positive integer")),
        },
    };
    if interval == "CUSTOM" && interval_days.is_none() {
        return Err(bad("intervalDays is required for CUSTOM interval"));
    }
    let slug = req_nonempty(opt_str(body, "slug", 120)?, "slug")?.map(|s| slugify_key(&s));
    let currency = req_nonempty(opt_str(body, "currency", 10)?, "currency")?
        .unwrap_or_else(|| "BDT".to_string())
        .to_uppercase();
    let is_public = match body.get("isPublic") {
        None => true,
        Some(Value::Bool(b)) => *b,
        Some(_) => return Err(bad("isPublic must be a boolean value")),
    };
    let metering = match body.get("metering") {
        None | Some(Value::Null) => None,
        Some(v @ Value::Object(_)) => Some(v.clone()),
        Some(_) => return Err(bad("metering must be an object")),
    };
    Ok(ConvertDto {
        slug,
        name: req_nonempty(opt_str(body, "name", 200)?, "name")?,
        description: opt_str(body, "description", 2000)?,
        price_text,
        currency,
        interval,
        interval_days,
        is_public,
        metering,
    })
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
        assert_eq!(parse_convert(&json!({})).unwrap().price_text, "0.00");
        assert!(parse_convert(&json!({"price": -1})).is_err());
        assert!(parse_convert(&json!({"interval":"CUSTOM"})).is_err());
    }
}
