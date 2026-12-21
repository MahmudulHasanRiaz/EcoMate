//! Effective-permission computation — Node
//! `common/permissions/effective-permissions.ts` +
//! `permissions-loader.ts` + `module-access.ts` (main `69d487c`),
//! pure part. DB reads live in `profile_store.rs`.
//!
//! Owner rules preserved verbatim: superadmin always all-open;
//! preset supremacy (a preset in use IS the access); the
//! `role !== 'admin'` judgement call for stray overrides; module
//! marks restrict a non-listed employee to marked modules only;
//! malformed stored JSON degrades to no keys, never crashes.

use serde_json::Value;

use super::permission_catalogue::ALL_PERMISSION_KEYS;

/// Employee role defaults without a preset (owner rule 2026-10-28).
pub const EMPLOYEE_DEFAULT_PERMISSIONS: &[&str] = &[
    "view_media",
    "view_customer_reviews",
    "approve_customer_reviews",
    "view_cod_mismatch",
];

/// Module-access marks (normal User Management toggles).
pub const MODULE_ACCESS_VALUES: &[&str] = &["packing", "pos", "orders"];

/// Permission keys each module mark grants.
pub fn module_permission_keys(mark: &str) -> &'static [&'static str] {
    match mark {
        "packing" => &["manage_packing"],
        "pos" => &["manage_pos_sessions", "view_pos_analytics"],
        "orders" => &[
            "view_orders",
            "edit_orders",
            "assign_orders",
            "change_status_orders",
            "book_courier_orders",
        ],
        _ => &[],
    }
}

/// Every grantable key, Node `getAllPermissions()` order.
pub fn all_permissions() -> Vec<String> {
    ALL_PERMISSION_KEYS.iter().map(|k| k.to_string()).collect()
}

/// True when `key` is a recognised permission key.
pub fn is_known_permission(key: &str) -> bool {
    ALL_PERMISSION_KEYS.contains(&key)
}

/// Node `asKeyArray`: non-array JSON → [], non-strings dropped.
pub fn as_key_array(value: Option<&Value>) -> Vec<String> {
    match value {
        Some(Value::Array(items)) => items
            .iter()
            .filter_map(|v| v.as_str().map(str::to_string))
            .collect(),
        _ => Vec::new(),
    }
}

/// Node `sanitizePermissions`: known keys only, deduped, order kept.
pub fn sanitize_permissions(keys: &[String]) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    for key in keys {
        if is_known_permission(key) && !out.contains(key) {
            out.push(key.clone());
        }
    }
    out
}

/// Node `sanitizeModuleAccess`: known marks only, deduped.
pub fn sanitize_module_access(value: Option<&Value>) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    for mark in as_key_array(value) {
        if MODULE_ACCESS_VALUES.contains(&mark.as_str()) && !out.contains(&mark) {
            out.push(mark);
        }
    }
    out
}

/// Node `permissionsForModuleAccess`: option order packing/pos/orders.
pub fn permissions_for_module_access(value: Option<&Value>) -> Vec<String> {
    let marks = sanitize_module_access(value);
    let mut out = Vec::new();
    for option in MODULE_ACCESS_VALUES {
        if marks.iter().any(|m| m == option) {
            out.extend(module_permission_keys(option).iter().map(|k| k.to_string()));
        }
    }
    out
}

/// Node `getRoleDefaultPermissions` (no preset in use fallback).
pub fn role_default_permissions(role: &str) -> Vec<String> {
    match role {
        "admin" => all_permissions(),
        "employee" => EMPLOYEE_DEFAULT_PERMISSIONS
            .iter()
            .map(|k| k.to_string())
            .collect(),
        "cashier" => module_permission_keys("pos")
            .iter()
            .map(|k| k.to_string())
            .collect(),
        "packing_assistant" => module_permission_keys("packing")
            .iter()
            .map(|k| k.to_string())
            .collect(),
        _ => Vec::new(),
    }
}

/// Inputs to Node `computeEffectivePermissions`.
#[derive(Debug, Clone, Default)]
pub struct EffectivePermissionsInput {
    /// Backend role (superadmin/admin/cashier/packing_assistant/
    /// employee/customer).
    pub role: String,
    /// Employee row exists (listed in employee management).
    pub employee_listed: bool,
    /// Linked access preset id present (even an empty preset counts).
    pub access_preset_id: Option<String>,
    /// Preset permission list (raw stored JSON).
    pub preset_permissions: Option<Value>,
    /// HR custom additions (raw stored JSON).
    pub override_permissions: Option<Value>,
    /// HR custom removals (raw stored JSON).
    pub denied_permissions: Option<Value>,
    /// Module-access marks (raw stored JSON).
    pub module_access: Option<Value>,
}

/// Node `computeEffectivePermissions`, branch for branch.
pub fn compute_effective_permissions(input: &EffectivePermissionsInput) -> Vec<String> {
    let role = input.role.as_str();
    if role == "superadmin" {
        return all_permissions();
    }
    if role == "customer" {
        return Vec::new();
    }
    let preset = as_key_array(input.preset_permissions.as_ref());
    let adds = as_key_array(input.override_permissions.as_ref());
    let denies = as_key_array(input.denied_permissions.as_ref());
    let listed = input.employee_listed && role != "admin";
    let preset_in_use = listed
        || input.access_preset_id.is_some()
        || (role != "admin" && (!adds.is_empty() || !denies.is_empty()));
    if preset_in_use {
        let mut granted_input = preset;
        granted_input.extend(adds);
        let granted = sanitize_permissions(&granted_input);
        let denied = sanitize_permissions(&denies);
        return granted
            .into_iter()
            .filter(|k| !denied.contains(k))
            .collect();
    }
    if role == "employee" && !sanitize_module_access(input.module_access.as_ref()).is_empty() {
        return sanitize_permissions(&permissions_for_module_access(input.module_access.as_ref()));
    }
    role_default_permissions(role)
}
