//! DTOs + error (Node access-presets dto/*.ts).
use axum::{
    Json,
    http::StatusCode,
    response::{IntoResponse, Response},
};
use ecomate_core::error::HttpError;
use ecomate_db::DbError;
use serde::Deserialize;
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

/// Outer None = absent (Node undefined), Some(None) = explicit null,
/// Some(Some(v)) = value. Node strips undefined, binds null.
pub(crate) fn de_present<'de, D, T>(d: D) -> Result<Option<Option<T>>, D::Error>
where
    D: serde::Deserializer<'de>,
    T: Deserialize<'de>,
{
    Ok(Some(Option::<T>::deserialize(d)?))
}

/// CreateAccessPresetDto; Update = PartialType.
#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AccessPresetBody {
    #[serde(default, deserialize_with = "de_present")]
    pub name: Option<Option<String>>,
    #[serde(default, deserialize_with = "de_present")]
    pub description: Option<Option<String>>,
    #[serde(default, deserialize_with = "de_present")]
    pub permissions: Option<Option<Vec<String>>>,
}

/// class-validator: name @IsNotEmpty, permissions @IsArray
/// @ArrayNotEmpty @IsString(each). Update keeps validators for
/// present non-null values.
pub fn validate(body: &AccessPresetBody, create: bool) -> Result<(), ApiError> {
    match &body.name {
        Some(Some(n)) if n.is_empty() => {
            return Err(ApiError::bad("name should not be empty"));
        }
        Some(None) | None if create => {
            return Err(ApiError::bad("name should not be empty"));
        }
        _ => {}
    }
    match &body.permissions {
        Some(Some(p)) if p.is_empty() => {
            return Err(ApiError::bad("permissions should not be empty"));
        }
        Some(None) | None if create => {
            return Err(ApiError::bad("permissions must be an array"));
        }
        _ => {}
    }
    Ok(())
}

/// Node permission-catalogue.ts CATALOGUE_MODULES (key, crud,
/// extra verbs) — generated keys are `{verb}_{module}` for CRUD
/// verbs view/create/edit/delete plus each extra verb.
const CATALOGUE_MODULES: &[(&str, bool, &[&str])] = &[
    ("analytics", true, &[]),
    ("users", true, &[]),
    ("access_presets", true, &[]),
    ("permissions", false, &["view"]),
    ("customers", true, &[]),
    ("customer_addresses", true, &[]),
    ("customer_reviews", true, &["approve"]),
    ("employees", true, &[]),
    ("departments", true, &[]),
    ("designations", true, &[]),
    ("employee_bank_accounts", true, &[]),
    (
        "orders",
        true,
        &[
            "assign",
            "change_status",
            "apply_discount",
            "refund",
            "trash",
            "book_courier",
        ],
    ),
    ("pos", false, &["manage_pos_sessions", "view_pos_analytics"]),
    ("packing", false, &["manage_packing"]),
    ("checkout_leads", true, &[]),
    ("refunds", true, &[]),
    ("payments", true, &["approve"]),
    ("gateways", true, &[]),
    ("accounts", true, &[]),
    ("accounting", false, &["view", "post_journal"]),
    ("commissions", true, &[]),
    ("external_stores", false, &["import_products"]),
    ("hr", false, &["view"]),
    ("payroll", true, &[]),
    ("hr_leave", true, &[]),
    ("hr_schedule", true, &[]),
    ("hr_shifts", true, &[]),
    ("hr_attendance", true, &[]),
    ("hr_attendance_devices", true, &[]),
    ("hr_settings", false, &[]),
    ("hr_ledgers", false, &["view"]),
    ("careers", true, &[]),
    ("products", true, &["manage_stock"]),
    ("categories", true, &[]),
    ("brands", true, &[]),
    ("tags", true, &[]),
    ("attributes", true, &[]),
    ("combos", true, &[]),
    ("size_charts", true, &[]),
    ("warehouses", true, &[]),
    ("inventory", true, &["approve_transfer", "adjust_stock"]),
    ("suppliers", true, &[]),
    ("purchases", true, &[]),
    ("opening_balances", true, &[]),
    ("shipment", true, &[]),
    ("shipping", true, &[]),
    ("delivery_areas", true, &[]),
    ("dispatch", false, &["manage_dispatch"]),
    ("couriers", true, &[]),
    (
        "courier_settlement",
        false,
        &["view", "import", "finalize", "adjust"],
    ),
    (
        "tracking",
        false,
        &["view", "manage_tracking_policy", "replay_tracking"],
    ),
    ("rtn", true, &[]),
    ("exchange", true, &[]),
    ("cod_mismatch", false, &["view", "resolve"]),
    ("campaigns", true, &[]),
    ("coupons", true, &[]),
    ("discounts", true, &[]),
    ("landing_pages", true, &[]),
    ("cms_pages", true, &[]),
    ("referrals", true, &[]),
    ("sales_channel", true, &[]),
    ("inbox", true, &["assign", "manage_channels"]),
    ("marketing", false, &["view", "manage"]),
    ("expenses", true, &[]),
    ("expense_categories", true, &[]),
    ("financial_periods", true, &[]),
    ("system_settings", true, &["modify_integrations"]),
    ("auth_settings", true, &[]),
    ("block_settings", true, &[]),
    ("blocked_entries", true, &[]),
    ("tasks", true, &[]),
    ("notifications", true, &[]),
    ("media", true, &["maintain"]),
    ("backup", false, &["manage_backup"]),
    ("import", false, &["run_import"]),
    ("security", false, &["view_security_dashboard"]),
    ("billing", false, &["view", "manage"]),
];
/// Node LEGACY_PERMISSION_KEYS (verbatim grantable keys).
const LEGACY_KEYS: &[&str] = &[
    "view_financial_summary",
    "manage_designations",
    "manage_presets",
    "refund_orders",
    "apply_discounts",
    "manage_employees",
    "manage_payroll",
    "manage_commissions",
    "manage_leave",
    "manage_schedule",
    "manage_attendance",
    "manage_hr_settings",
    "manage_attendance_devices",
    "manage_attendance_adjustments",
    "import_courier_settlement",
    "finalize_courier_settlement",
    "adjust_courier_settlement",
    "manage_stock",
    "modify_integrations",
    "run_import",
    "view_security_dashboard",
    "run_stock_reconciliation",
    "manage_packing",
    "manage_pos_sessions",
    "view_pos_analytics",
];

/// Node isCatalogueKey.
pub fn is_catalogue_key(key: &str) -> bool {
    if LEGACY_KEYS.contains(&key) {
        return true;
    }
    CATALOGUE_MODULES.iter().any(|(module, crud, extras)| {
        let Some(verb) = key.strip_suffix(module).and_then(|p| p.strip_suffix('_')) else {
            return false;
        };
        (*crud && matches!(verb, "view" | "create" | "edit" | "delete")) || extras.contains(&verb)
    })
}

/// Node PermissionsService.assertKnownKeys.
pub fn assert_known_keys(keys: Option<&[String]>) -> Result<(), ApiError> {
    let Some(keys) = keys.filter(|k| !k.is_empty()) else {
        return Ok(());
    };
    let unknown: Vec<&str> = keys
        .iter()
        .map(String::as_str)
        .filter(|k| !is_catalogue_key(k))
        .collect();
    if unknown.is_empty() {
        return Ok(());
    }
    Err(ApiError::bad(format!(
        "Unknown permission {}: {}",
        if unknown.len() == 1 { "key" } else { "keys" },
        unknown.join(", ")
    )))
}

/// Node common/permissions/no-escalation assertNoEscalation:
/// actor None (no resolved user) skips, as undefined does in Node.
pub fn assert_no_escalation(
    actor: Option<&[String]>,
    granted: Option<&[String]>,
) -> Result<(), ApiError> {
    let Some(granted) = granted.filter(|g| !g.is_empty()) else {
        return Ok(());
    };
    let Some(actor) = actor else {
        return Ok(());
    };
    let beyond: Vec<&str> = granted
        .iter()
        .map(String::as_str)
        .filter(|k| !actor.iter().any(|a| a == k))
        .collect();
    if beyond.is_empty() {
        return Ok(());
    }
    Err(ApiError::forbidden(format!(
        "Cannot grant access you do not hold: {} (access preset)",
        beyond.join(", ")
    )))
}

/// JS parseInt for query params (see departments dto).
pub fn parse_int_js(v: Option<&str>, default: i64) -> Option<i64> {
    let s = match v {
        None | Some("") => return Some(default),
        Some(s) => s.trim_start(),
    };
    let (sign, rest) = match s.strip_prefix('-') {
        Some(r) => (-1i64, r),
        None => (1i64, s.strip_prefix('+').unwrap_or(s)),
    };
    let digits: String = rest.chars().take_while(|c| c.is_ascii_digit()).collect();
    if digits.is_empty() {
        return None;
    }
    digits.parse::<i64>().ok().map(|n| sign * n)
}

/// Node findAll: perPage = min(100, max(1, floor(perPage) || 20)).
pub fn clamp_per_page(raw: Option<i64>) -> i64 {
    match raw {
        None | Some(0) => 20,
        Some(v) => v.clamp(1, 100),
    }
}

/// Node escapeLikePattern.
pub fn escape_like(v: &str) -> String {
    let mut out = String::with_capacity(v.len());
    for c in v.chars() {
        if matches!(c, '\\' | '%' | '_') {
            out.push('\\');
        }
        out.push(c);
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn catalogue_keys() {
        assert!(is_catalogue_key("view_orders"));
        assert!(is_catalogue_key("book_courier_orders"));
        assert!(is_catalogue_key("manage_presets")); // legacy
        assert!(is_catalogue_key("view_permissions")); // extra, crud false
        assert!(!is_catalogue_key("create_permissions"));
        assert!(!is_catalogue_key("view_hr_settings")); // no keys at all
        assert!(!is_catalogue_key("nonsense"));
        assert!(!is_catalogue_key("view_orders_extra"));
    }
    #[test]
    fn known_keys_and_escalation() {
        let bad = vec!["view_orders".to_string(), "bogus".to_string()];
        assert!(assert_known_keys(Some(&bad)).is_err());
        assert!(assert_known_keys(Some(&[])).is_ok());
        let actor = vec!["view_orders".to_string()];
        assert!(assert_no_escalation(Some(&actor), Some(&bad)).is_err());
        assert!(assert_no_escalation(None, Some(&bad)).is_ok());
        assert!(assert_no_escalation(Some(&actor), Some(&actor)).is_ok());
    }
    #[test]
    fn validate_and_escape() {
        assert!(validate(&AccessPresetBody::default(), true).is_err());
        assert!(validate(&AccessPresetBody::default(), false).is_ok());
        assert_eq!(escape_like("a%b_c\\d"), "a\\%b\\_c\\\\d");
    }
}
