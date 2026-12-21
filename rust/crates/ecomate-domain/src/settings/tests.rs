//! Golden tests from Node rules (system-settings controller,
//! auth/smtp/block/landing services).
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]

use super::model::{BrandDisplay, LoginMethod, SettingFamilyEntitlements, SettingMap};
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
