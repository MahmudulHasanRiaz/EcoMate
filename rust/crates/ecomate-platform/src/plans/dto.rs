//! Plans DTO validation (Node create-plan / create-plan-version /
//! update-plan DTOs) + feature/limits/media-retention guards.
//! Money stays exact Decimal from the JSON number text.

use std::collections::HashSet;

use ecomate_core::error::HttpError;
use rust_decimal::Decimal;
use serde_json::Value;

use super::catalogue::{DEPENDENCY_MAP, EXPLICIT_ONLY};
use super::pricing::{LIMIT_KEYS, decimal_of, int_of, is_limit_key, unknown_feature_keys};
use crate::error::ApiError;

pub(super) fn bad(m: impl Into<String>) -> ApiError {
    ApiError(HttpError::bad_request(m))
}
pub(super) fn conflict(m: impl Into<String>) -> ApiError {
    ApiError(HttpError::conflict(m))
}

fn present<'a>(body: &'a Value, key: &str) -> Option<&'a Value> {
    body.get(key).filter(|v| !v.is_null())
}
fn opt_string(body: &Value, key: &str, min: usize) -> Result<Option<String>, ApiError> {
    match present(body, key) {
        None => Ok(None),
        Some(Value::String(s)) => {
            if s.chars().count() < min {
                Err(bad(format!(
                    "{key} must be longer than or equal to {min} characters"
                )))
            } else {
                Ok(Some(s.clone()))
            }
        }
        Some(_) => Err(bad(format!("{key} must be a string"))),
    }
}
fn opt_bool(body: &Value, key: &str) -> Result<Option<bool>, ApiError> {
    match present(body, key) {
        None => Ok(None),
        Some(Value::Bool(b)) => Ok(Some(*b)),
        Some(_) => Err(bad(format!("{key} must be a boolean value"))),
    }
}
fn opt_int(body: &Value, key: &str, min: i64) -> Result<Option<i64>, ApiError> {
    match present(body, key) {
        None => Ok(None),
        Some(v) => {
            let n =
                int_of(Some(v)).ok_or_else(|| bad(format!("{key} must be an integer number")))?;
            if n < min {
                return Err(bad(format!("{key} must not be less than {min}")));
            }
            Ok(Some(n))
        }
    }
}

#[derive(Clone)]
pub(super) struct VersionInput {
    pub price: Decimal,
    pub currency: Option<String>,
    pub interval: Option<String>,
    pub interval_days: Option<i64>,
    pub trial_days: Option<i64>,
    pub features: Option<Vec<String>>,
    pub limits: Option<Value>,
    pub grace_days: Option<i64>,
    pub effective_from: Option<String>,
    pub pricing: Option<Value>,
}

fn parse_version_fields(body: &Value) -> Result<VersionInput, ApiError> {
    let price = present(body, "price")
        .and_then(decimal_of)
        .ok_or_else(|| bad("price must be a number conforming to the specified constraints"))?;
    if price < Decimal::ZERO {
        return Err(bad("price must not be less than 0"));
    }
    let interval = opt_string(body, "interval", 0)?;
    if let Some(i) = &interval
        && !["MONTHLY", "YEARLY", "CUSTOM"].contains(&i.as_str())
    {
        return Err(bad(
            "interval must be one of the following values: MONTHLY, YEARLY, CUSTOM",
        ));
    }
    let features = match present(body, "features") {
        None => None,
        Some(Value::Array(items)) => {
            let mut out = Vec::new();
            for item in items {
                let Some(s) = item.as_str() else {
                    return Err(bad("each value in features must be a string"));
                };
                out.push(s.to_string());
            }
            Some(out)
        }
        Some(_) => return Err(bad("features must be an array")),
    };
    let limits = match present(body, "limits") {
        None => None,
        Some(v @ Value::Object(_)) => Some(v.clone()),
        Some(_) => return Err(bad("limits must be an object")),
    };
    let pricing = present(body, "pricing").cloned();
    Ok(VersionInput {
        price,
        currency: opt_string(body, "currency", 0)?,
        interval,
        interval_days: opt_int(body, "intervalDays", 1)?,
        trial_days: opt_int(body, "trialDays", 0)?,
        features,
        limits,
        grace_days: opt_int(body, "graceDays", 0)?,
        effective_from: opt_string(body, "effectiveFrom", 0)?,
        pricing,
    })
}

pub(super) struct CreatePlan {
    pub slug: String,
    pub name: String,
    pub description: Option<String>,
    pub is_public: Option<bool>,
    pub is_free: Option<bool>,
    pub sort_order: Option<i64>,
    pub badge: Option<String>,
    pub version: VersionInput,
}

fn valid_slug(s: &str) -> bool {
    let bytes = s.as_bytes();
    (3..=60).contains(&bytes.len())
        && bytes
            .iter()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || *b == b'-')
        && bytes.first().is_some_and(|b| *b != b'-')
        && bytes.last().is_some_and(|b| *b != b'-')
}

pub(super) fn parse_create(body: &Value) -> Result<CreatePlan, ApiError> {
    let slug = present(body, "slug")
        .and_then(Value::as_str)
        .ok_or_else(|| bad("slug must be a string"))?
        .to_string();
    if !valid_slug(&slug) {
        return Err(bad(
            "slug must be 3–60 lowercase letters, numbers or hyphens, starting and ending with a letter or number",
        ));
    }
    let name = opt_string(body, "name", 2)?.ok_or_else(|| bad("name must be a string"))?;
    Ok(CreatePlan {
        slug,
        name,
        description: opt_string(body, "description", 0)?,
        is_public: opt_bool(body, "isPublic")?,
        is_free: opt_bool(body, "isFree")?,
        sort_order: opt_int(body, "sortOrder", 0)?,
        badge: opt_string(body, "badge", 0)?,
        version: parse_version_fields(body)?,
    })
}

pub(super) fn parse_version(body: &Value) -> Result<VersionInput, ApiError> {
    parse_version_fields(body)
}

#[derive(Default, Clone)]
pub(super) struct UpdatePlan {
    pub name: Option<String>,
    pub description: Option<String>,
    pub is_active: Option<bool>,
    pub is_public: Option<bool>,
    pub is_free: Option<bool>,
    pub sort_order: Option<i64>,
    pub badge: Option<String>,
}

pub(super) fn parse_update(body: &Value) -> Result<UpdatePlan, ApiError> {
    Ok(UpdatePlan {
        name: opt_string(body, "name", 2)?,
        description: opt_string(body, "description", 0)?,
        is_active: opt_bool(body, "isActive")?,
        is_public: opt_bool(body, "isPublic")?,
        is_free: opt_bool(body, "isFree")?,
        sort_order: opt_int(body, "sortOrder", 0)?,
        badge: opt_string(body, "badge", 0)?,
    })
}

/// Node assertKnownFeatureKeys.
pub(super) fn assert_known_features(features: Option<&[String]>) -> Result<(), ApiError> {
    let Some(features) = features.filter(|f| !f.is_empty()) else {
        return Ok(());
    };
    let explicit: Vec<&String> = features
        .iter()
        .filter(|k| EXPLICIT_ONLY.contains(&k.as_str()))
        .collect();
    if !explicit.is_empty() {
        let joined = explicit
            .iter()
            .map(|s| s.as_str())
            .collect::<Vec<_>>()
            .join(", ");
        return Err(bad(format!(
            "Feature key(s) {joined} are explicit-only and cannot be included in a plan; unlock per subscription instead."
        )));
    }
    let unknown = unknown_feature_keys(features);
    if !unknown.is_empty() {
        return Err(bad(format!(
            "Unknown feature key(s): {}. Pick from the feature catalogue.",
            unknown.join(", ")
        )));
    }
    Ok(())
}

/// Node assertFeatureDependencyClosure.
pub(super) fn assert_closure(features: Option<&[String]>, context: &str) -> Result<(), ApiError> {
    let Some(features) = features.filter(|f| !f.is_empty()) else {
        return Ok(());
    };
    if features.iter().any(|f| f == "*") {
        return Ok(());
    }
    let held: HashSet<&str> = features.iter().map(String::as_str).collect();
    let mut missing: HashSet<&str> = HashSet::new();
    let mut visited: HashSet<&str> = HashSet::new();
    let mut queue: Vec<&str> = features.iter().map(String::as_str).collect();
    while let Some(key) = queue.pop() {
        if !visited.insert(key) {
            continue;
        }
        if let Some((_, deps)) = DEPENDENCY_MAP.iter().find(|(k, _)| *k == key) {
            for dep in *deps {
                if !held.contains(dep) {
                    missing.insert(dep);
                }
                queue.push(dep);
            }
        }
    }
    if missing.is_empty() {
        return Ok(());
    }
    let mut sorted: Vec<&str> = missing.into_iter().collect();
    sorted.sort_unstable();
    Err(bad(format!(
        "{context} is missing required feature dependencies: {}. Add the prerequisite feature(s) or remove the feature(s) that need them.",
        sorted.join(", ")
    )))
}

/// Node assertValidLimits + media-retention guard.
pub(super) fn assert_limits(limits: Option<&Value>) -> Result<(), ApiError> {
    let Some(limits) = limits else { return Ok(()) };
    let Some(map) = limits.as_object() else {
        return Err(bad("limits must be an object of limit key to number"));
    };
    for (key, value) in map {
        if !is_limit_key(key) && key != "mediaRetentionDays" {
            let mut allowed: Vec<&str> = LIMIT_KEYS.to_vec();
            allowed.push("mediaRetentionDays");
            return Err(bad(format!(
                "Unknown limit key: {key}. Known keys: {}.",
                allowed.join(", ")
            )));
        }
        if key == "mediaRetentionDays" {
            continue;
        }
        if decimal_of(value).is_none_or(|d| d < Decimal::ZERO) {
            return Err(bad(format!(
                "limits.{key} must be a non-negative number (omit the key for unlimited)"
            )));
        }
    }
    if let Some(raw) = map.get("mediaRetentionDays")
        && !int_of(Some(raw)).is_some_and(|n| (30..=3650).contains(&n))
    {
        return Err(bad(
            "limits.mediaRetentionDays must be an integer between 30 and 3650",
        ));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn slug_and_guards() {
        assert!(valid_slug("growth-2"));
        assert!(!valid_slug("-growth"));
        assert!(!valid_slug("ab"));
        assert!(assert_known_features(Some(&["store_migration".to_string()])).is_err());
        assert!(assert_closure(Some(&["admin_coupons".to_string()]), "This plan").is_err());
        assert!(assert_limits(Some(&json!({"mediaRetentionDays": 10}))).is_err());
        assert!(assert_limits(Some(&json!({"products": 5}))).is_ok());
    }
}
