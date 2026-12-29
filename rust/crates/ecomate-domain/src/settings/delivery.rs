//! Delivery-charge rules (Boss decision 2026-12-30).
//!
//! Main/General config is the default, each EcoMate Website may
//! override it (Class C keys). One canonical question on every
//! surface — storefront display, landing, checkout, order
//! derivation: "is a delivery rate set for this store?" Presence
//! of a value decides, never its size: an explicit `0` is free
//! delivery (configured), an absent/invalid value is not.
//!
//! - `options` mode: configured iff at least one active shipping
//!   option exists (amount 0 included).
//! - `auto_district` mode: configured iff a valid `delivery_charge`
//!   row exists (0 included), or an active `custom_amount` zone
//!   exists (0 included), or `district_charges` is a non-empty
//!   valid map.
//!
//! The last rate can never be removed: write surfaces validate
//! through here so a store can only reach free delivery by
//! explicitly writing `0`, never by deleting its rate. The
//! hardcoded landing 60/120 fallback stays until the config-less
//! tenant census is filled (see delivery census 2026-12-30);
//! nothing here reintroduces a silent default charge.

use std::str::FromStr;

use rust_decimal::Decimal;
use serde_json::Value;

/// Scalar delivery keys (Class C: General default + website
/// override). Options/zones are tenant-wide tables, not keys.
pub const DELIVERY_SETTING_KEYS: [&str; 4] = [
    "shipping_mode",
    "delivery_charge",
    "free_delivery_min",
    "district_charges",
];

/// Shown when a write would remove the store's last delivery
/// rate. Bilingual: the merchant reading it may work in either.
pub const LAST_DELIVERY_RATE_MESSAGE: &str = "শেষ delivery rate মোছা যাবে না — আগে নতুন rate যোগ করুন, অথবা 0 বসিয়ে free delivery করুন (the last delivery rate cannot be removed; add a new rate first, or set 0 for free delivery)";

/// Order-create last defence when no rate is configured at all:
/// never a silent 0, never a silent fallback charge.
pub const DELIVERY_NOT_CONFIGURED_MESSAGE: &str = "Delivery charge is not set for this store yet. Please contact the store to complete your order.";

#[must_use]
pub fn is_delivery_setting_key(key: &str) -> bool {
    DELIVERY_SETTING_KEYS.contains(&key)
}

/// A stored amount counts only when it parses as a number >= 0.
/// Explicit `"0"` is `Some(0)` (free); absent, empty, negative or
/// non-numeric is `None` (not configured).
#[must_use]
pub fn delivery_amount(raw: Option<&str>) -> Option<Decimal> {
    let text = raw?.trim();
    if text.is_empty() {
        return None;
    }
    Decimal::from_str(text).ok().filter(|d| *d >= Decimal::ZERO)
}

/// Parsed `district_charges` map. `Some` only for a valid JSON
/// object whose every value is a number >= 0 (empty object is
/// `Some(vec![])` — valid, but configures nothing). Absent or
/// invalid is `None`.
#[must_use]
pub fn district_charges_map(raw: Option<&str>) -> Option<Vec<(String, Decimal)>> {
    let text = raw?.trim();
    if text.is_empty() {
        return None;
    }
    let parsed: Value = serde_json::from_str(text).ok()?;
    let obj = parsed.as_object()?;
    let mut out = Vec::with_capacity(obj.len());
    for (district, value) in obj {
        if district.trim().is_empty() {
            return None;
        }
        let amount = value
            .as_number()
            .and_then(|n| Decimal::from_str(&n.to_string()).ok())
            .filter(|d| *d >= Decimal::ZERO)?;
        out.push((district.clone(), amount));
    }
    Some(out)
}

/// Value validation for every delivery-key write surface
/// (General writer, website override writer, onboarding).
/// Clearing a rate is not a value: free delivery is explicit
/// `0`, so empty/negative/non-numeric amounts are rejected.
pub fn validate_delivery_setting_value(key: &str, value: &str) -> Result<(), String> {
    match key {
        "shipping_mode" => {
            if value == "options" || value == "auto_district" {
                Ok(())
            } else {
                Err("shipping_mode must be one of: options, auto_district".to_string())
            }
        }
        "delivery_charge" | "free_delivery_min" => {
            if delivery_amount(Some(value)).is_some() {
                Ok(())
            } else {
                Err(format!(
                    "{key} must be a number greater than or equal to 0 (set 0 for free delivery; the rate cannot be cleared)"
                ))
            }
        }
        "district_charges" => {
            if district_charges_map(Some(value)).is_some() {
                Ok(())
            } else {
                Err(
                    "district_charges must be a JSON object of district names to charges greater than or equal to 0"
                        .to_string(),
                )
            }
        }
        _ => Ok(()),
    }
}

/// The canonical configured check. `mode` absent/unknown derives
/// as `auto_district`, matching order derivation's else-branch.
#[must_use]
pub fn delivery_configured(
    mode: Option<&str>,
    delivery_charge_raw: Option<&str>,
    district_charges_raw: Option<&str>,
    active_options: i64,
    active_custom_zones: i64,
) -> bool {
    if mode == Some("options") {
        return active_options > 0;
    }
    delivery_amount(delivery_charge_raw).is_some()
        || active_custom_zones > 0
        || district_charges_map(district_charges_raw).is_some_and(|m| !m.is_empty())
}

/// Deleting/deactivating this option would leave options mode
/// with no rate at all.
#[must_use]
pub fn option_removal_blocked(
    mode: Option<&str>,
    active_options: i64,
    target_active: bool,
) -> bool {
    mode == Some("options") && target_active && active_options <= 1
}

/// Deleting/deactivating/re-typing this zone would leave
/// auto_district mode with no rate at all. A zone is only the
/// last rate when no valid default charge and no district map
/// remain.
#[must_use]
pub fn zone_removal_blocked(
    mode: Option<&str>,
    delivery_charge_raw: Option<&str>,
    district_charges_raw: Option<&str>,
    active_custom_zones: i64,
    target_active_custom: bool,
) -> bool {
    mode != Some("options")
        && target_active_custom
        && active_custom_zones <= 1
        && delivery_amount(delivery_charge_raw).is_none()
        && !district_charges_map(district_charges_raw).is_some_and(|m| !m.is_empty())
}

/// Onboarding confirmation storage (census §3.2): the merchant
/// confirms inside-Dhaka / outside-Dhaka charges (60/120 are
/// editable suggestions in the UI, never a silent seed).
/// `delivery_charge` carries the inside rate and two zone groups
/// pin each district to its confirmed rate, so an unmatched
/// district can never fall through to the maximum by accident.
/// Returns (settings, zones) where a zone is
/// (label, amount, districts).
pub type ConfirmedDeliverySettings = Vec<(String, String)>;
/// One confirmed zone group: (label, amount, districts).
pub type ConfirmedDeliveryZone = (String, Decimal, Vec<String>);

#[must_use]
pub fn confirmed_delivery_config(
    inside_dhaka: Decimal,
    outside_dhaka: Decimal,
    all_districts: &[&str],
) -> (ConfirmedDeliverySettings, Vec<ConfirmedDeliveryZone>) {
    let settings = vec![
        ("shipping_mode".to_string(), "auto_district".to_string()),
        ("delivery_charge".to_string(), inside_dhaka.to_string()),
    ];
    let outside: Vec<String> = all_districts
        .iter()
        .filter(|d| **d != "Dhaka")
        .map(|d| (*d).to_string())
        .collect();
    let zones = vec![
        (
            "Inside Dhaka".to_string(),
            inside_dhaka,
            vec!["Dhaka".to_string()],
        ),
        ("Outside Dhaka".to_string(), outside_dhaka, outside),
    ];
    (settings, zones)
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]
mod tests {
    use super::*;

    fn d(s: &str) -> Decimal {
        Decimal::from_str(s).unwrap()
    }

    #[test]
    fn explicit_zero_is_configured_free_absent_is_not() {
        assert_eq!(delivery_amount(Some("0")), Some(Decimal::ZERO));
        assert_eq!(delivery_amount(Some(" 0.00 ")), Some(d("0.00")));
        assert_eq!(delivery_amount(None), None);
        assert_eq!(delivery_amount(Some("")), None);
        assert_eq!(delivery_amount(Some("-60")), None);
        assert_eq!(delivery_amount(Some("abc")), None);

        // auto_district: explicit 0 configures, absent does not.
        assert!(delivery_configured(
            Some("auto_district"),
            Some("0"),
            None,
            0,
            0
        ));
        assert!(!delivery_configured(
            Some("auto_district"),
            None,
            None,
            0,
            0
        ));
        assert!(!delivery_configured(None, Some(""), Some("{}"), 0, 0));
        // A custom zone (even amount 0, counted by caller) or a
        // district map with an explicit 0 also configures.
        assert!(delivery_configured(Some("auto_district"), None, None, 0, 1));
        assert!(delivery_configured(
            Some("auto_district"),
            None,
            Some(r#"{"Dhaka":0}"#),
            0,
            0
        ));
        // Invalid stored values never configure.
        assert!(!delivery_configured(
            Some("auto_district"),
            Some("abc"),
            Some(r#"{"Dhaka":-5}"#),
            0,
            0
        ));
    }

    #[test]
    fn options_mode_needs_one_active_option() {
        assert!(delivery_configured(Some("options"), None, None, 1, 0));
        assert!(!delivery_configured(
            Some("options"),
            Some("60"),
            None,
            0,
            3
        ));
    }

    #[test]
    fn write_values_are_validated() {
        assert!(validate_delivery_setting_value("delivery_charge", "0").is_ok());
        assert!(validate_delivery_setting_value("delivery_charge", "60.50").is_ok());
        assert!(validate_delivery_setting_value("delivery_charge", "").is_err());
        assert!(validate_delivery_setting_value("delivery_charge", "-1").is_err());
        assert!(validate_delivery_setting_value("delivery_charge", "free").is_err());
        assert!(validate_delivery_setting_value("free_delivery_min", "0").is_ok());
        assert!(validate_delivery_setting_value("free_delivery_min", "").is_err());
        assert!(validate_delivery_setting_value("shipping_mode", "options").is_ok());
        assert!(validate_delivery_setting_value("shipping_mode", "auto_district").is_ok());
        assert!(validate_delivery_setting_value("shipping_mode", "").is_err());
        assert!(validate_delivery_setting_value("shipping_mode", "flat").is_err());
        assert!(
            validate_delivery_setting_value("district_charges", r#"{"Dhaka":0,"Sylhet":120}"#)
                .is_ok()
        );
        assert!(validate_delivery_setting_value("district_charges", "{}").is_ok());
        assert!(validate_delivery_setting_value("district_charges", "").is_err());
        assert!(validate_delivery_setting_value("district_charges", r#"{"Dhaka":-1}"#).is_err());
        assert!(validate_delivery_setting_value("district_charges", r#"{"Dhaka":"60"}"#).is_err());
        assert!(validate_delivery_setting_value("district_charges", "[]").is_err());
        // Non-delivery keys are not this module's business.
        assert!(validate_delivery_setting_value("store_name", "").is_ok());
    }

    #[test]
    fn last_rate_removal_is_blocked() {
        // Last active option in options mode: blocked. Inactive
        // target or auto mode: allowed (rate lives elsewhere).
        assert!(option_removal_blocked(Some("options"), 1, true));
        assert!(!option_removal_blocked(Some("options"), 2, true));
        assert!(!option_removal_blocked(Some("options"), 1, false));
        assert!(!option_removal_blocked(Some("auto_district"), 1, true));

        // Last custom zone with no charge/map behind it: blocked.
        assert!(zone_removal_blocked(
            Some("auto_district"),
            None,
            None,
            1,
            true
        ));
        // Explicit free charge behind it: zone may go.
        assert!(!zone_removal_blocked(
            Some("auto_district"),
            Some("0"),
            None,
            1,
            true
        ));
        assert!(!zone_removal_blocked(
            Some("auto_district"),
            None,
            Some(r#"{"Dhaka":60}"#),
            1,
            true
        ));
        assert!(!zone_removal_blocked(
            Some("auto_district"),
            None,
            None,
            2,
            true
        ));
        assert!(!zone_removal_blocked(Some("options"), None, None, 1, true));
    }

    #[test]
    fn confirmed_onboarding_config_pins_both_rates() {
        let districts = ["Dhaka", "Sylhet", "Khulna"];
        let (settings, zones) = confirmed_delivery_config(d("0"), d("120"), &districts);
        assert!(settings.contains(&("shipping_mode".into(), "auto_district".into())));
        // Inside rate is the explicit free 0 the merchant confirmed.
        assert!(settings.contains(&("delivery_charge".into(), "0".into())));
        assert_eq!(zones.len(), 2);
        assert_eq!(zones[0].1, Decimal::ZERO);
        assert_eq!(zones[0].2, vec!["Dhaka".to_string()]);
        assert_eq!(zones[1].1, d("120"));
        assert_eq!(zones[1].2, vec!["Sylhet".to_string(), "Khulna".to_string()]);
    }
}
