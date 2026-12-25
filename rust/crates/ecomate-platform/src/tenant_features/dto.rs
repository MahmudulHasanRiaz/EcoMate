//! Per-tenant feature overrides — pure rules (Boss 2026-12-25:
//! every feature/micro toggleable per tenant from the console;
//! disabled = hidden + backend 403, never locked-visible).
//!
//! Storage: one `PlatformSetting` row per tenant,
//! key `tenant_feature_overrides:<tenantId>`, value
//! `{"enabled":[...],"disabled":[...]}`. No new table / DDL: the
//! platform DB is pre-existing and Rust runs no migrations, and
//! PlatformSetting is the established key/value JSON store
//! (domains, billing_settings, mfa_policy). A tenant with no
//! overrides has no row.
//!
//! Semantics: overrides are applied LAST in the entitlement
//! union (plan ∪ add-ons ∪ unlocks ∪ system set), so a disabled
//! override removes a feature even when the plan/add-on grants
//! it, and an enabled override adds one the plan lacks. The
//! plan wildcard `*` is expanded to the catalogue (minus
//! explicit-only keys, which `*` never satisfied) before
//! disabled keys are removed, so disabling one feature of a
//! `*` plan does not leave the wildcard granting it back.
//! Dependency-orphan pruning still runs after overrides, so
//! disabling a prerequisite also hides its children.

use serde_json::{Value, json};

use crate::error::ApiError;
use crate::plans::catalogue::{EXPLICIT_ONLY, FEATURE_KEYS, dependencies_of, prune_orphans};
use ecomate_core::error::HttpError;

/// PlatformSetting key for one tenant's overrides.
pub fn setting_key(tenant_id: &str) -> String {
    format!("tenant_feature_overrides:{tenant_id}")
}

/// Setting-key prefix (registry batch load).
pub const SETTING_KEY_PREFIX: &str = "tenant_feature_overrides:";

/// One tenant's feature overrides. Invariant: catalogue keys
/// only, no duplicates, a key is never in both lists (disabled
/// wins when parsing a stored row that somehow has both —
/// fail closed).
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct FeatureOverrides {
    /// Features granted by override regardless of plan/add-ons.
    pub enabled: Vec<String>,
    /// Features removed by override even if plan/add-ons grant.
    pub disabled: Vec<String>,
}

impl FeatureOverrides {
    /// True when neither list carries anything (row deletable).
    pub fn is_empty(&self) -> bool {
        self.enabled.is_empty() && self.disabled.is_empty()
    }

    /// Override state of one key: Some(true) enabled override,
    /// Some(false) disabled override, None = no override.
    pub fn state_of(&self, key: &str) -> Option<bool> {
        if self.disabled.iter().any(|k| k == key) {
            Some(false)
        } else if self.enabled.iter().any(|k| k == key) {
            Some(true)
        } else {
            None
        }
    }

    /// Stored JSON shape.
    pub fn to_value(&self) -> Value {
        json!({ "enabled": self.enabled, "disabled": self.disabled })
    }
}

fn catalogue_keys(value: Option<&Value>) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    if let Some(items) = value.and_then(Value::as_array) {
        for item in items {
            if let Some(key) = item.as_str()
                && FEATURE_KEYS.contains(&key)
                && !out.iter().any(|k| k == key)
            {
                out.push(key.to_string());
            }
        }
    }
    out
}

/// Parse a stored PlatformSetting value (object, or legacy
/// JSON-text string row). Lenient: unknown keys dropped, a key
/// in both lists resolves to disabled.
pub fn parse_stored(value: &Value) -> FeatureOverrides {
    let parsed;
    let value = match value {
        Value::String(s) => {
            parsed = serde_json::from_str::<Value>(s).unwrap_or(Value::Null);
            &parsed
        }
        other => other,
    };
    let disabled = catalogue_keys(value.get("disabled"));
    let enabled = catalogue_keys(value.get("enabled"))
        .into_iter()
        .filter(|k| !disabled.contains(k))
        .collect();
    FeatureOverrides { enabled, disabled }
}

/// Apply overrides to a base entitlement union (already
/// order-deduped by the caller), then prune dependency orphans.
/// `*` expansion happens only when something is disabled, so
/// untouched wildcard tenants keep the exact legacy snapshot.
pub fn apply_overrides(base: Vec<String>, overrides: &FeatureOverrides) -> Vec<String> {
    if overrides.is_empty() {
        return prune_orphans(base);
    }
    let mut out: Vec<String> = Vec::new();
    for feature in base {
        if feature == "*" && !overrides.disabled.is_empty() {
            // Expand: every catalogue key `*` satisfied (all but
            // explicit-only), minus disabled. Explicit keys the
            // tenant also holds directly arrive as their own
            // entries in `base` and survive unless disabled.
            for key in FEATURE_KEYS {
                if EXPLICIT_ONLY.contains(key) || overrides.disabled.iter().any(|k| k == key) {
                    continue;
                }
                if !out.iter().any(|k| k == key) {
                    out.push(key.to_string());
                }
            }
            continue;
        }
        if overrides.disabled.contains(&feature) {
            continue;
        }
        if !out.contains(&feature) {
            out.push(feature);
        }
    }
    for key in &overrides.enabled {
        if !overrides.disabled.contains(key) && !out.contains(key) {
            out.push(key.clone());
        }
    }
    prune_orphans(out)
}

/// Transitive catalogue prerequisites of `key` (excluding `key`).
pub fn prerequisites(key: &str) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    let mut stack: Vec<&str> = dependencies_of(key).to_vec();
    while let Some(dep) = stack.pop() {
        if out.iter().any(|k| k == dep) {
            continue;
        }
        out.push(dep.to_string());
        stack.extend(dependencies_of(dep));
    }
    out
}

/// Add enabled-override entries for every prerequisite of the
/// enabled keys that the base union does not already grant, so
/// enabling a child feature from the console actually takes
/// effect instead of being pruned as a dependency orphan.
/// Prerequisites the operator explicitly disabled are left
/// disabled (the child then stays ineffective, visibly).
pub fn with_prerequisites(overrides: &mut FeatureOverrides, base: &[String]) {
    let granted = |key: &str| {
        base.iter().any(|k| k == key)
            || (base.iter().any(|k| k == "*") && !EXPLICIT_ONLY.contains(&key))
    };
    let seeds = overrides.enabled.clone();
    for key in &seeds {
        for dep in prerequisites(key) {
            if granted(&dep)
                || overrides.enabled.contains(&dep)
                || overrides.disabled.contains(&dep)
            {
                continue;
            }
            overrides.enabled.push(dep);
        }
    }
}

fn bad(message: impl Into<String>) -> ApiError {
    ApiError(HttpError::bad_request(message))
}

fn validate_key(key: &str) -> Result<String, ApiError> {
    let key = key.trim();
    if FEATURE_KEYS.contains(&key) {
        Ok(key.to_string())
    } else {
        Err(bad(format!(
            "Unknown feature key: {key}. Pick from the feature catalogue."
        )))
    }
}

fn validate_keys(value: Option<&Value>, field: &str) -> Result<Vec<String>, ApiError> {
    let Some(value) = value else {
        return Ok(Vec::new());
    };
    let items = value
        .as_array()
        .ok_or_else(|| bad(format!("{field} must be an array")))?;
    if items.len() > FEATURE_KEYS.len() {
        return Err(bad(format!(
            "{field} must contain no more than {} elements",
            FEATURE_KEYS.len()
        )));
    }
    let mut out: Vec<String> = Vec::new();
    for item in items {
        let key = item
            .as_str()
            .ok_or_else(|| bad(format!("each value in {field} must be a string")))?;
        let key = validate_key(key)?;
        if !out.contains(&key) {
            out.push(key);
        }
    }
    Ok(out)
}

/// Validated PUT /api/tenants/{id}/features body. Two shapes:
/// single toggle `{key, enabled}` (`enabled: null` or
/// `{key, clear: true}` clears the override), or full replace
/// `{enabled: [...], disabled: [...]}`.
#[derive(Debug, PartialEq, Eq)]
pub enum PutBody {
    /// Set/clear one key's override (None = clear).
    Single {
        /// Catalogue key.
        key: String,
        /// Desired effective state; None clears the override.
        enabled: Option<bool>,
    },
    /// Replace the whole override set verbatim.
    Replace(FeatureOverrides),
}

/// Parse + validate a PUT body; unknown keys are a 400, never
/// silently stored.
pub fn parse_put(body: &Value) -> Result<PutBody, ApiError> {
    if !body.is_object() {
        return Err(bad("body must be an object"));
    }
    if let Some(raw_key) = body.get("key") {
        let key = raw_key
            .as_str()
            .ok_or_else(|| bad("key must be a string"))?;
        let key = validate_key(key)?;
        if body.get("clear").and_then(Value::as_bool) == Some(true) {
            return Ok(PutBody::Single { key, enabled: None });
        }
        return match body.get("enabled") {
            Some(Value::Bool(enabled)) => Ok(PutBody::Single {
                key,
                enabled: Some(*enabled),
            }),
            Some(Value::Null) => Ok(PutBody::Single { key, enabled: None }),
            _ => Err(bad("enabled must be a boolean value")),
        };
    }
    if body.get("enabled").is_none() && body.get("disabled").is_none() {
        return Err(bad("body must carry {key, enabled} or {enabled, disabled}"));
    }
    let enabled = validate_keys(body.get("enabled"), "enabled")?;
    let disabled = validate_keys(body.get("disabled"), "disabled")?;
    if let Some(key) = enabled.iter().find(|k| disabled.contains(k)) {
        return Err(bad(format!(
            "feature {key} cannot be both enabled and disabled"
        )));
    }
    Ok(PutBody::Replace(FeatureOverrides { enabled, disabled }))
}

/// Apply a single-toggle to the stored overrides, keeping the
/// stored set minimal: toggling to the state the base union
/// already grants clears any override instead of recording a
/// redundant one (so a later plan change is not masked).
/// `base` = plan ∪ add-ons ∪ unlocks ∪ system set, pre-override.
pub fn apply_single(
    overrides: &mut FeatureOverrides,
    base: &[String],
    key: &str,
    enabled: Option<bool>,
) {
    overrides.enabled.retain(|k| k != key);
    overrides.disabled.retain(|k| k != key);
    let base_grants = base.iter().any(|k| k == key)
        || (base.iter().any(|k| k == "*") && !EXPLICIT_ONLY.contains(&key));
    match enabled {
        Some(true) if !base_grants => overrides.enabled.push(key.to_string()),
        Some(false) if base_grants => overrides.disabled.push(key.to_string()),
        _ => {}
    }
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]
mod tests {
    use super::*;

    fn v(items: &[&str]) -> Vec<String> {
        items.iter().map(|s| s.to_string()).collect()
    }

    fn ov(enabled: &[&str], disabled: &[&str]) -> FeatureOverrides {
        FeatureOverrides {
            enabled: v(enabled),
            disabled: v(disabled),
        }
    }

    #[test]
    fn disabled_removes_plan_and_addon_grant() {
        let out = apply_overrides(
            v(&["admin_products", "admin_orders", "admin_coupons"]),
            &ov(&[], &["admin_coupons"]),
        );
        assert_eq!(out, v(&["admin_products", "admin_orders"]));
    }

    #[test]
    fn enabled_adds_missing_feature() {
        let out = apply_overrides(v(&["admin_products"]), &ov(&["admin_orders"], &[]));
        assert_eq!(out, v(&["admin_products", "admin_orders"]));
    }

    #[test]
    fn disabling_prerequisite_prunes_children() {
        let out = apply_overrides(
            v(&["admin_products", "admin_orders", "admin_coupons"]),
            &ov(&[], &["admin_products"]),
        );
        assert_eq!(out, v(&["admin_orders"]));
    }

    #[test]
    fn wildcard_expands_only_when_disabling() {
        // Untouched wildcard snapshot is byte-identical legacy.
        assert_eq!(apply_overrides(v(&["*"]), &ov(&[], &[])), v(&["*"]));
        assert_eq!(
            apply_overrides(v(&["*"]), &ov(&["store_migration"], &[])),
            v(&["*", "store_migration"])
        );
        let out = apply_overrides(v(&["*", "store_migration"]), &ov(&[], &["admin_hr"]));
        assert!(!out.iter().any(|k| k == "*"));
        assert!(!out.iter().any(|k| k == "admin_hr"));
        assert!(!out.iter().any(|k| k == "admin_hr_careers")); // orphan-pruned
        assert!(out.iter().any(|k| k == "admin_products"));
        // Explicit-only key held directly survives expansion…
        assert!(out.iter().any(|k| k == "store_migration"));
        // …and can itself be disabled.
        let out = apply_overrides(v(&["*", "store_migration"]), &ov(&[], &["store_migration"]));
        assert!(!out.iter().any(|k| k == "store_migration"));
        assert!(out.iter().any(|k| k == "*") || out.iter().any(|k| k == "admin_hr"));
    }

    #[test]
    fn stored_parse_disabled_wins_and_unknown_dropped() {
        let parsed = parse_stored(&json!({
            "enabled": ["admin_hr", "nope", "admin_orders"],
            "disabled": ["admin_hr"]
        }));
        assert_eq!(parsed, ov(&["admin_orders"], &["admin_hr"]));
        let legacy = parse_stored(&json!("{\"enabled\":[\"admin_hr\"]}"));
        assert_eq!(legacy, ov(&["admin_hr"], &[]));
        assert_eq!(parse_stored(&Value::Null), FeatureOverrides::default());
    }

    #[test]
    fn put_shapes_validated() {
        assert_eq!(
            parse_put(&json!({"key": "admin_hr", "enabled": false})).unwrap(),
            PutBody::Single {
                key: "admin_hr".into(),
                enabled: Some(false)
            }
        );
        assert_eq!(
            parse_put(&json!({"key": "admin_hr", "enabled": null})).unwrap(),
            PutBody::Single {
                key: "admin_hr".into(),
                enabled: None
            }
        );
        assert_eq!(
            parse_put(&json!({"enabled": ["admin_hr"], "disabled": []})).unwrap(),
            PutBody::Replace(ov(&["admin_hr"], &[]))
        );
        assert!(parse_put(&json!({"key": "*", "enabled": true})).is_err());
        assert!(parse_put(&json!({"key": "nope", "enabled": true})).is_err());
        assert!(parse_put(&json!({"enabled": ["admin_hr"], "disabled": ["admin_hr"]})).is_err());
        assert!(parse_put(&json!({})).is_err());
    }

    #[test]
    fn single_toggle_keeps_overrides_minimal() {
        let base = v(&["admin_products", "admin_orders"]);
        let mut o = ov(&[], &[]);
        // Turning off a plan feature records a disabled override.
        apply_single(&mut o, &base, "admin_orders", Some(false));
        assert_eq!(o, ov(&[], &["admin_orders"]));
        // Turning it back on clears the override (plan grants it).
        apply_single(&mut o, &base, "admin_orders", Some(true));
        assert_eq!(o, ov(&[], &[]));
        // Turning on a missing feature records an enabled override;
        // turning it off again clears rather than disabling.
        apply_single(&mut o, &base, "admin_hr", Some(true));
        assert_eq!(o, ov(&["admin_hr"], &[]));
        apply_single(&mut o, &base, "admin_hr", Some(false));
        assert_eq!(o, ov(&[], &[]));
        // Wildcard base: disabling records, enabling clears.
        apply_single(&mut o, &v(&["*"]), "admin_hr", Some(false));
        assert_eq!(o, ov(&[], &["admin_hr"]));
        apply_single(&mut o, &v(&["*"]), "admin_hr", Some(true));
        assert_eq!(o, ov(&[], &[]));
        // Explicit-only is not granted by `*`.
        apply_single(&mut o, &v(&["*"]), "store_migration", Some(true));
        assert_eq!(o, ov(&["store_migration"], &[]));
    }

    #[test]
    fn prerequisites_auto_enabled_unless_disabled() {
        let mut o = ov(&["admin_coupons"], &[]);
        with_prerequisites(&mut o, &v(&["admin_orders"]));
        assert!(o.enabled.contains(&"admin_coupons".to_string()));
        assert!(o.enabled.contains(&"admin_products".to_string()));
        assert!(!o.enabled.contains(&"admin_orders".to_string())); // base grants
        let mut o = ov(&["admin_coupons"], &["admin_products"]);
        with_prerequisites(&mut o, &[]);
        assert!(!o.enabled.contains(&"admin_products".to_string()));
    }
}
