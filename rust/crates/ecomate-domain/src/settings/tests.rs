//! Golden tests from Node rules (system-settings controller,
//! auth/smtp/block/landing services).
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]

use super::errors::SettingsError;
use super::model::{
    BrandDisplay, LoginMethod, SettingClass, SettingFamilyEntitlements, SettingMap, SettingScope,
};
use super::registry::*;
use super::rules::*;
use std::collections::BTreeMap;

fn map(pairs: &[(&str, &str)]) -> SettingMap {
    pairs
        .iter()
        .map(|(k, v)| (k.to_string(), v.to_string()))
        .collect()
}

#[test]
fn secret_key_pattern_covers_future_keys() {
    for k in [
        "storage_r2_secret_key",
        "courier_hoorin_api_key",
        "marketing_app_secret",
        "smtp_pass",
        "db_password",
        "oauth_access_token",
        "tls_private_key",
        "some_credential_blob",
        "ADMIN_SECRET",
    ] {
        assert!(is_secret_setting_key(k), "{k}");
    }
    for k in [
        "store_name",
        "smtp_host",
        "passenger_count",
        "tokenizer_mode",
    ] {
        // Node regex: token alone is NOT in secret pattern.
        assert!(!is_secret_setting_key(k), "{k}");
    }
}

#[test]
fn redact_sets_presence_and_clears_value() {
    let mut m = map(&[
        ("storage_r2_secret_key", "live-secret"),
        ("smtp_pass", "********"),
        ("empty_api_key", ""),
        ("store_name", "Eco"),
        ("already_set", "true"),
    ]);
    redact_secret_settings(&mut m);
    assert_eq!(m["storage_r2_secret_key"], "");
    assert_eq!(m["storage_r2_secret_key_set"], "true");
    assert_eq!(m["smtp_pass"], "********");
    assert!(!m.contains_key("smtp_pass_set"));
    assert!(!m.contains_key("empty_api_key_set"));
    assert_eq!(m["store_name"], "Eco");
}

#[test]
fn secret_write_keep_on_empty_or_mask() {
    assert!(!should_persist_setting("x_api_key", ""));
    assert!(!should_persist_setting("x_api_key", "••••••••"));
    assert!(should_persist_setting("x_api_key", "new-key"));
    assert!(should_persist_setting("store_name", ""));
}

#[test]
fn unentitled_families_stripped() {
    let mut m = map(&[
        ("smtp_host", "h"),
        ("storage_bucket", "b"),
        ("price_label", "x"),
        ("store_name", "Eco"),
    ]);
    strip_unentitled_families(&mut m, SettingFamilyEntitlements::default());
    assert_eq!(m.len(), 1);
    let mut m2 = map(&[("smtp_host", "h"), ("storage_bucket", "b")]);
    strip_unentitled_families(
        &mut m2,
        SettingFamilyEntitlements {
            smtp_server: true,
            ..Default::default()
        },
    );
    assert!(m2.contains_key("smtp_host") && !m2.contains_key("storage_bucket"));
}

#[test]
fn brand_color_hex_only() {
    let m = map(&[("c", "#0aF"), ("bad", "red;evil"), ("long", "#112233")]);
    assert_eq!(brand_color(&m, "c", "#000"), "#0aF");
    assert_eq!(brand_color(&m, "bad", "#000"), "#000");
    assert_eq!(brand_color(&m, "long", "#000"), "#112233");
    assert_eq!(brand_color(&m, "missing", "#fff"), "#fff");
}

#[test]
fn brand_display_known_modes_only() {
    assert_eq!(
        brand_display(Some(r#"[{"display":"logo"}]"#)),
        BrandDisplay::Logo
    );
    assert_eq!(
        brand_display(Some(r#"[{"display":"name+logo"}]"#)),
        BrandDisplay::NameLogo
    );
    assert_eq!(brand_display(Some("not json")), BrandDisplay::Name);
    assert_eq!(brand_display(None), BrandDisplay::Name);
}

#[test]
fn login_methods_normalization() {
    let d = normalize_login_methods(None, true);
    assert!(d.password && d.email_otp && !d.phone_otp);
    // phone stored on but no SMS -> off; default falls to enabled.
    let m = normalize_login_methods(
        Some(r#"{"password":false,"emailOtp":true,"phoneOtp":true,"default":"phoneOtp"}"#),
        false,
    );
    assert!(!m.phone_otp && m.default == LoginMethod::EmailOtp);
    // SMS available -> phone on, default kept.
    let m = normalize_login_methods(
        Some(r#"{"password":false,"emailOtp":false,"phoneOtp":true,"default":"phoneOtp"}"#),
        true,
    );
    assert!(m.phone_otp && m.default == LoginMethod::PhoneOtp);
    // all off -> defaults, never lock out.
    let m = normalize_login_methods(
        Some(r#"{"password":false,"emailOtp":false,"phoneOtp":false}"#),
        true,
    );
    assert!(m.password && m.email_otp);
    // malformed -> defaults.
    assert_eq!(
        normalize_login_methods(Some("{"), true).default,
        LoginMethod::Password
    );
}

#[test]
fn social_providers_union_fixed_order() {
    assert_eq!(
        social_providers(&["facebook"], &["google", "unknown"]),
        vec!["google", "facebook"]
    );
    assert!(social_providers(&[], &[]).is_empty());
}

#[test]
fn auth_secret_mask_never_persisted() {
    let v = auth_provider_view("google", true, Some("cid"), true);
    assert_eq!(v.client_secret, "••••••••");
    assert!(v.has_client_secret);
    let v = auth_provider_view("google", false, None, false);
    assert_eq!(v.client_secret, "");
    assert!(!auth_secret_should_persist(Some("••••••••")));
    assert!(!auth_secret_should_persist(None));
    assert!(auth_secret_should_persist(Some("")));
    assert!(auth_secret_should_persist(Some("real")));
}

#[test]
fn smtp_error_sanitized() {
    let s = sanitize_smtp_error("535 auth failed password=hunter2 token: abc");
    assert!(s.starts_with("SMTP authentication failed: "));
    assert!(!s.contains("hunter2") && !s.contains("abc"));
    assert!(s.contains("password: [redacted]"));
    let s = sanitize_smtp_error("connect smtp://user:pass@host failed");
    assert!(s.contains("//[redacted]@host"));
    assert_eq!(sanitize_smtp_error(""), "SMTP operation failed.");
    assert_eq!(parse_smtp_port(Some("587")), Some(587));
    assert_eq!(parse_smtp_port(Some("0")), None);
    assert_eq!(parse_smtp_port(Some("65536")), None);
    assert_eq!(parse_smtp_port(Some("25x")), None);
}

#[test]
fn landing_slug_rules() {
    assert!(validate_landing_slug("summer-sale-2026").is_ok());
    assert!(validate_landing_slug("Summer").is_err());
    assert!(validate_landing_slug("a_b").is_err());
    assert!(validate_landing_slug("").is_err());
    assert!(validate_landing_create(Some("  "), Some("x")).is_err());
    assert!(validate_landing_create(Some("T"), Some("x")).is_ok());
    let _ = BTreeMap::<String, String>::new();
}

#[test]
fn registry_classification_counts_and_sorted_unique() {
    // 137 classified (A29/B82/C26) + 15 Phase 0 orphans
    // (A+8, B+7) = 152; module keys code-evidenced on top.
    assert_eq!(GENERAL_ONLY_KEYS.len(), 38);
    assert_eq!(WEBSITE_ONLY_KEYS.len(), 92);
    assert_eq!(OVERRIDE_KEYS.len(), 26);
    assert_eq!(MODULE_KEYS.len(), 26); // + inbox_analytics_config (P1)
    for keys in [GENERAL_ONLY_KEYS, WEBSITE_ONLY_KEYS, OVERRIDE_KEYS] {
        let mut sorted = keys.to_vec();
        sorted.sort_unstable();
        sorted.dedup();
        assert_eq!(keys, sorted.as_slice(), "sorted + unique");
    }
    let module_keys: Vec<&str> = MODULE_KEYS.iter().map(|(k, _)| *k).collect();
    let mut sorted = module_keys.clone();
    sorted.sort_unstable();
    sorted.dedup();
    assert_eq!(module_keys, sorted, "module sorted + unique");
    // No key in two classes (binary search would lie).
    for k in GENERAL_ONLY_KEYS {
        assert!(!WEBSITE_ONLY_KEYS.contains(k) && !OVERRIDE_KEYS.contains(k));
        assert_eq!(setting_class(k), Some(SettingClass::GeneralOnly));
        assert_eq!(setting_class(k).map(SettingClass::code), Some('A'));
    }
    for k in WEBSITE_ONLY_KEYS {
        assert!(!OVERRIDE_KEYS.contains(k));
        assert_eq!(setting_class(k), Some(SettingClass::WebsiteOnly));
    }
    for k in OVERRIDE_KEYS {
        assert_eq!(
            setting_class(k),
            Some(SettingClass::GeneralDefaultWebsiteOverride)
        );
    }
    for (k, class) in MODULE_KEYS {
        assert_eq!(setting_class(k), Some(*class), "{k}");
        assert!(!GENERAL_ONLY_KEYS.contains(k));
        assert!(!WEBSITE_ONLY_KEYS.contains(k));
        assert!(!OVERRIDE_KEYS.contains(k));
    }
    assert_eq!(setting_class("no_such_key_xyz"), None);
    assert!(!is_allowlisted_setting_key("no_such_key_xyz"));
}

#[test]
fn registry_orphan_keys_classified() {
    for k in [
        "tracking_google_analytics_measurement_id",
        "tracking_google_tag_manager_id",
        "tracking_meta_capi_token",
        "tracking_meta_test_event_code",
        "tracking_snapchat_pixel_id",
        "tracking_tiktok_pixel_id",
        "tracking_updated_at",
        "tracking_meta_destinations",
        "tracking_meta_pixel_id",
    ] {
        assert_eq!(setting_class(k), Some(SettingClass::WebsiteOnly), "{k}");
    }
    for k in [
        "cache_version",
        "inventory_enabled",
        "webhook_telegram_bot_token",
        "webhook_telegram_chat_id",
        "webhook_telegram_enabled",
        "webhook_telegram_events",
        "webhook_updated_at",
        "webhook_url",
    ] {
        assert_eq!(setting_class(k), Some(SettingClass::GeneralOnly), "{k}");
    }
    // Module keys keep their evidenced scope.
    assert_eq!(
        setting_class("storage_r2_bucket"),
        Some(SettingClass::GeneralOnly)
    );
    assert_eq!(
        setting_class("payments.editAllowed"),
        Some(SettingClass::GeneralOnly)
    );
    assert_eq!(
        setting_class("tracking_meta_access_token"),
        Some(SettingClass::WebsiteOnly)
    );
}

#[test]
fn validate_write_matrix() {
    use SettingScope::{General, Website};
    // A: General ok, website rejected. B: inverse. C: either.
    assert!(validate_setting_write("currency", General).is_ok());
    assert_eq!(
        validate_setting_write("currency", Website),
        Err(SettingsError::SettingKeyWrongScope {
            key: "currency".into(),
            scope: "website"
        })
    );
    assert!(validate_setting_write("store_name", Website).is_ok());
    assert_eq!(
        validate_setting_write("store_name", General),
        Err(SettingsError::SettingKeyWrongScope {
            key: "store_name".into(),
            scope: "general"
        })
    );
    assert!(validate_setting_write("delivery_charge", General).is_ok());
    assert!(validate_setting_write("delivery_charge", Website).is_ok());
    // Module keys follow their class; unknown always rejected.
    assert!(validate_setting_write("mfa_policy", General).is_ok());
    assert!(validate_setting_write("mfa_policy", Website).is_err());
    assert!(validate_setting_write("tracking_success_policy", Website).is_ok());
    assert!(validate_setting_write("tracking_success_policy", General).is_err());
    for scope in [General, Website] {
        assert_eq!(
            validate_setting_write("db_only_mystery", scope),
            Err(SettingsError::UnknownSettingKey("db_only_mystery".into()))
        );
    }
    // Batch: first failure wins, in input order.
    assert!(validate_setting_writes(["currency", "delivery_charge"], General).is_ok());
    assert_eq!(
        validate_setting_writes(["currency", "store_name"], General),
        Err(SettingsError::SettingKeyWrongScope {
            key: "store_name".into(),
            scope: "general"
        })
    );
}

#[test]
fn resolve_precedence_per_class() {
    let website = map(&[
        ("currency", "USD"),       // A: ignored
        ("store_name", "Site"),    // B: wins
        ("delivery_charge", "80"), // C: override wins
        ("mystery", "site"),       // unknown: ignored
    ]);
    let general = map(&[
        ("currency", "BDT"),
        ("store_name", "General"),
        ("delivery_charge", "60"),
        ("store_phone", "01"),  // C: inherited
        ("mystery", "general"), // unknown: pass-through
        ("storage_r2_bucket", "b"),
    ]);
    let defaults = map(&[
        ("currency", "EUR"),
        ("store_name", "Default"),
        ("delivery_charge", "50"),
        ("free_delivery_min", "1000"), // C default only
        ("seo_title", "T"),            // B default only
        ("mystery_default", "x"),      // unknown default: ignored
    ]);
    let out = resolve_settings(&website, &general, &defaults, false);
    assert_eq!(out["currency"], "BDT");
    assert_eq!(out["store_name"], "Site");
    assert_eq!(out["delivery_charge"], "80");
    assert_eq!(out["store_phone"], "01");
    assert_eq!(out["free_delivery_min"], "1000");
    assert_eq!(out["seo_title"], "T");
    assert_eq!(out["mystery"], "general");
    assert_eq!(out["storage_r2_bucket"], "b");
    assert!(!out.contains_key("mystery_default"));
    // Single-key form agrees; absent everywhere stays absent.
    assert_eq!(
        resolve_setting("store_name", &website, &general, &defaults, false).as_deref(),
        Some("Site")
    );
    assert_eq!(
        resolve_setting("hero_slides", &website, &general, &defaults, false),
        None
    );
}

#[test]
fn resolve_dual_read_soak_fallback() {
    let website = map(&[]);
    let general = map(&[("store_name", "Legacy"), ("currency", "BDT")]);
    let defaults = map(&[("store_name", "Default")]);
    // Soak on: B key missing on website falls back to the
    // still-live General row (old path keeps working).
    let out = resolve_settings(&website, &general, &defaults, true);
    assert_eq!(out["store_name"], "Legacy");
    // Soak off: stale General B row ignored, code default used.
    let out = resolve_settings(&website, &general, &defaults, false);
    assert_eq!(out["store_name"], "Default");
    // Website value beats General in both modes.
    let website = map(&[("store_name", "Site")]);
    for dual in [true, false] {
        let out = resolve_settings(&website, &general, &defaults, dual);
        assert_eq!(out["store_name"], "Site");
    }
}

#[test]
fn resolve_whole_blob_and_empty_presence() {
    // JSON blob override replaces whole, never deep-merged.
    let website = map(&[("menu_config", r#"{"a":1}"#)]);
    let general = map(&[("menu_config", r#"{"a":0,"b":2}"#)]);
    let out = resolve_settings(&website, &general, &map(&[]), false);
    assert_eq!(out["menu_config"], r#"{"a":1}"#);
    // Present-empty override wins over General default
    // (explicitly cleared); deleting the row re-inherits.
    let website = map(&[("store_phone", "")]);
    let general = map(&[("store_phone", "01")]);
    let out = resolve_settings(&website, &general, &map(&[]), false);
    assert_eq!(out["store_phone"], "");
    let out = resolve_settings(&map(&[]), &general, &map(&[]), false);
    assert_eq!(out["store_phone"], "01");
}
