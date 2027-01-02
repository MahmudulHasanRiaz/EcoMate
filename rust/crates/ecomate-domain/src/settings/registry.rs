//! Setting-key allowlist registry + override resolution for
//! Multiple EcoMate Website (Phase 1, dark: nothing here is
//! wired into a write path yet).
//!
//! Classes (Boss-approved classification, settings inventory
//! 2026-12-27 + Phase 0 orphan classification):
//! - A `GeneralOnly`: tenant-wide, never per-website.
//! - B `WebsiteOnly`: each EcoMate Website owns its value.
//! - C `GeneralDefaultWebsiteOverride`: General row is the
//!   default, a website row overrides it whole-blob.
//!
//! The generic writer (`POST /api/system-settings/{key}`) has
//! no allowlist today, so live DB-only keys exist. Enforcement
//! (`validate_setting_write`) is provided ready but must only
//! be wired after the census/soak, or unknown module keys in
//! live DBs would start failing writes. Resolution is safe to
//! use dark: unknown keys pass through from General only.

use super::errors::SettingsError;
use super::model::{SettingClass, SettingMap, SettingScope};

/// Class A keys (38): General scope only. Sorted for binary search.
pub const GENERAL_ONLY_KEYS: &[&str] = &[
    "accounting_enabled",
    "admin_app_store_url",
    "admin_email",
    "admin_favicon",
    "admin_play_store_url",
    "admin_tagline",
    "admin_title",
    "app_name",
    "app_url",
    "cache_version",
    "currency",
    "currency_symbol",
    "default_timezone",
    "inventory_enabled",
    "login_methods",
    "pagination_default",
    "pathao_rating_calibration",
    "pos_app_store_url",
    "pos_play_store_url",
    "smtp_from_email",
    "smtp_from_name",
    "smtp_host",
    "smtp_pass",
    "smtp_port",
    "smtp_user",
    // Centralized tracking groups: tenant-wide document,
    // per-target selection via TrackingGroupAssignment.
    "tracking_groups",
    "tracking_relay_enabled",
    "tracking_send_external_store_orders",
    "tracking_send_incomplete_conversion_orders",
    "tracking_send_manual_orders",
    "tracking_send_pos_orders",
    "tracking_send_website_orders",
    "webhook_telegram_bot_token",
    "webhook_telegram_chat_id",
    "webhook_telegram_enabled",
    "webhook_telegram_events",
    "webhook_updated_at",
    "webhook_url",
];
/// Class B keys (92): website scope only. Sorted for binary search.
pub const WEBSITE_ONLY_KEYS: &[&str] = &[
    "about_us_text",
    "app_store_url",
    "brand_accent",
    "brand_bg",
    "brand_border",
    "brand_danger",
    "brand_primary",
    "brand_primary_dark",
    "brand_shadow_soft",
    "brand_shadow_strong",
    "brand_success",
    "brand_text",
    "canonical_domain",
    "company_ceo_name",
    "company_certifications",
    "company_name",
    "company_registration",
    "company_team_size",
    "default_variant_selected",
    "faq_items",
    "footer_copyright",
    "footer_description",
    "hero_secondary_banner",
    "hero_secondary_banner_alt",
    "hero_slides",
    "hide_oos_products",
    "homepage_sections",
    "hours_details",
    "hours_label",
    "menu_config",
    "meta_pixel_enabled",
    "navigation_categories",
    "navigation_items",
    "payment_info",
    "play_store_url",
    "search_engine_indexing",
    "seo_description",
    "seo_keywords",
    "seo_title",
    "shipping_info",
    "show_reviews",
    "size_chart_enabled",
    "store_logo",
    "store_name",
    "store_systems",
    "store_tagline",
    "storefront_app_store_url",
    "storefront_favicon",
    "storefront_og_image",
    "storefront_play_store_url",
    "storefront_url",
    "thanks_page_description",
    "thanks_page_subtitle",
    "thanks_page_title",
    "theme_document",
    "theme_document_draft",
    "theme_document_revisions",
    "tiktok_pixel_enabled",
    "tracking_clarity_enabled",
    "tracking_clarity_project_id",
    "tracking_consent_required",
    "tracking_ga4_api_secret",
    "tracking_ga4_enabled",
    "tracking_ga4_measurement_id",
    "tracking_ga4_server_events_enabled",
    "tracking_google_ads_conversion_id",
    "tracking_google_ads_conversion_label",
    "tracking_google_ads_label_add_payment_info",
    "tracking_google_ads_label_add_to_cart",
    "tracking_google_ads_label_initiate_checkout",
    "tracking_google_ads_label_page_view",
    "tracking_google_ads_label_search",
    "tracking_google_ads_label_view_content",
    "tracking_google_analytics_measurement_id",
    "tracking_google_tag_manager_id",
    "tracking_meta_capi_token",
    "tracking_meta_destinations",
    "tracking_meta_enabled",
    "tracking_meta_pixel_id",
    "tracking_meta_purchase_mode",
    "tracking_meta_test_event_code",
    "tracking_meta_validated_status",
    "tracking_snapchat_pixel_id",
    "tracking_tiktok_access_token",
    "tracking_tiktok_enabled",
    "tracking_tiktok_pixel_code",
    "tracking_tiktok_pixel_id",
    "tracking_tiktok_purchase_mode",
    "tracking_tiktok_test_code",
    "tracking_tiktok_test_mode",
    "tracking_tiktok_validated_status",
    "tracking_updated_at",
];
/// Class C keys (28): General default + website override. Sorted.
pub const OVERRIDE_KEYS: &[&str] = &[
    "blocked_phone_message",
    "checkout_coupon_default_expanded",
    "checkout_district_enabled",
    "checkout_district_required",
    "checkout_email_enabled",
    "checkout_email_required",
    "checkout_notes_default_expanded",
    "checkout_thana_enabled",
    "checkout_thana_required",
    "default_locale",
    "delivery_charge",
    "delivery_info_enabled",
    "delivery_info_rows",
    "delivery_info_title",
    "district_charges",
    "free_delivery_min",
    "maintenance_mode",
    "order_call_number",
    "order_whatsapp",
    "shipping_mode",
    "social_facebook",
    "social_instagram",
    "social_messenger_username",
    "social_whatsapp",
    "social_youtube",
    "store_address",
    "store_email",
    "store_phone",
];
/// Module keys: `SystemSetting` keys owned by non-website
/// modules, found by grepping Rust read/write sites (evidence
/// per key). Not in the A/B/C classification; class here is
/// the scope they must keep once enforcement lands. Tracking
/// keys are `WebsiteOnly` by family (every classified
/// `tracking_*` credential/id key is class B) — inferred,
/// needs Boss confirmation before enforcement. Sorted by key.
///
/// Gap: this list is code-evidenced only. Keys written solely
/// by admin/DB (generic writer, no allowlist) cannot be
/// enumerated from Rust; the Phase 0 census + soak must close
/// that before `validate_setting_write` is enforced.
pub const MODULE_KEYS: &[(&str, SettingClass)] = &[
    (
        "checkout_lead_supersede_phone_window_days",
        SettingClass::GeneralOnly,
    ), // orders/create_leads.rs settings()
    (
        "courier_settlement_cash_account_id",
        SettingClass::GeneralOnly,
    ), // settlement/repo_courier_journal.rs setting()
    (
        "courier_settlement_require_warning_ack",
        SettingClass::GeneralOnly,
    ), // settlement/repo_courier_money.rs setting()
    (
        "courier_settlement_residual_threshold",
        SettingClass::GeneralOnly,
    ), // settlement/repo_courier_journal.rs setting()
    ("default_office_note", SettingClass::GeneralOnly),
    // inbox/analytics.rs ANALYTICS_CONFIG_KEY (tenant-wide).
    ("inbox_analytics_config", SettingClass::GeneralOnly), // courier/handlers.rs SystemSetting upsert
    ("marketing_allocation_mode", SettingClass::GeneralOnly), // marketing/handlers_allocation.rs key='...'
    ("marketing_app_id", SettingClass::GeneralOnly), // worker bodies_marketing/sync.rs key IN (...)
    ("marketing_app_secret", SettingClass::GeneralOnly), // worker bodies_marketing/sync.rs key IN (...)
    ("marketing_campaign_aliases", SettingClass::GeneralOnly), // marketing/handlers.rs SystemSetting upsert
    ("mfa_policy", SettingClass::GeneralOnly), // settings/mfa.rs own endpoint; generic writer blocks it separately
    ("payments.editAllowed", SettingClass::GeneralOnly), // payments/dto.rs PAYMENT_SETTING_KEYS
    ("payments.staffAutoVerified", SettingClass::GeneralOnly), // payments/dto.rs PAYMENT_SETTING_KEYS
    ("payments.staffRefundsAllowed", SettingClass::GeneralOnly), // payments/dto.rs PAYMENT_SETTING_KEYS
    ("price_label", SettingClass::GeneralOnly), // settings/handlers.rs gated_feature_for_key + strip_unentitled_families
    ("referral_settings", SettingClass::GeneralOnly), // referrals/handlers.rs SystemSetting upsert
    ("storage_provider", SettingClass::GeneralOnly), // tenant_backup/storage.rs STORAGE_KEYS
    ("storage_r2_access_key", SettingClass::GeneralOnly), // tenant_backup/storage.rs STORAGE_KEYS
    ("storage_r2_bucket", SettingClass::GeneralOnly), // tenant_backup/storage.rs STORAGE_KEYS
    ("storage_r2_endpoint", SettingClass::GeneralOnly), // tenant_backup/storage.rs STORAGE_KEYS
    ("storage_r2_public_url", SettingClass::GeneralOnly), // media/handlers_maint.rs key = '...'
    ("storage_r2_secret_key", SettingClass::GeneralOnly), // tenant_backup/storage.rs STORAGE_KEYS
    ("tracking_advanced_matching", SettingClass::WebsiteOnly), // tracking/handlers.rs settings()
    ("tracking_customer_external_id", SettingClass::WebsiteOnly), // tracking/handlers.rs settings()
    ("tracking_meta_access_token", SettingClass::WebsiteOnly), // worker bodies_tracking.rs settings()
    ("tracking_success_policy", SettingClass::WebsiteOnly), // tracking/handlers_shared.rs settings_map()
];

/// Class of a setting key, or `None` when the key is not in
/// the allowlist (unknown / DB-only key).
#[must_use]
pub fn setting_class(key: &str) -> Option<SettingClass> {
    if GENERAL_ONLY_KEYS.binary_search(&key).is_ok() {
        Some(SettingClass::GeneralOnly)
    } else if WEBSITE_ONLY_KEYS.binary_search(&key).is_ok() {
        Some(SettingClass::WebsiteOnly)
    } else if OVERRIDE_KEYS.binary_search(&key).is_ok() {
        Some(SettingClass::GeneralDefaultWebsiteOverride)
    } else {
        MODULE_KEYS
            .binary_search_by(|(k, _)| (*k).cmp(key))
            .ok()
            .map(|i| MODULE_KEYS[i].1)
    }
}

/// True when the key is allowlisted in any class.
#[must_use]
pub fn is_allowlisted_setting_key(key: &str) -> bool {
    setting_class(key).is_some()
}

/// Validate one setting write against the allowlist.
/// DARK: not wired into write paths yet (see module docs).
///
/// - unknown key: rejected;
/// - class B (website-only) in General scope: rejected;
/// - class A (General-only) in website scope: rejected;
/// - class C: either scope (General = default, website =
///   override).
pub fn validate_setting_write(key: &str, scope: SettingScope) -> Result<(), SettingsError> {
    match (setting_class(key), scope) {
        (None, _) => Err(SettingsError::UnknownSettingKey(key.to_string())),
        (Some(SettingClass::WebsiteOnly), SettingScope::General)
        | (Some(SettingClass::GeneralOnly), SettingScope::Website) => {
            Err(SettingsError::SettingKeyWrongScope {
                key: key.to_string(),
                scope: scope.label(),
            })
        }
        (Some(_), _) => Ok(()),
    }
}

/// Validate a batch of keys for one scope; first failure wins
/// (input order), so callers can report the offending key.
pub fn validate_setting_writes<'a>(
    keys: impl IntoIterator<Item = &'a str>,
    scope: SettingScope,
) -> Result<(), SettingsError> {
    for key in keys {
        validate_setting_write(key, scope)?;
    }
    Ok(())
}

/// Resolve one key: website -> General -> code default,
/// narrowed by class. Whole-blob: a present value replaces
/// the lower layer entirely (values are strings; JSON blobs
/// are never deep-merged). Presence wins even when the stored
/// value is empty — clearing an override means deleting the
/// website row, not storing "" (config truth: absent =
/// inherit/hidden, present-empty = explicitly cleared).
///
/// - A / module-General: General, else default; website row
///   ignored (it should not exist; allowlist rejects it).
/// - B / module-website: website, else default. With
///   `dual_read` (migration soak, old General rows still
///   live) a missing website value falls back to General
///   before the default; with it off, General B rows are
///   ignored so stale pre-migration values cannot leak into
///   a website that never set them.
/// - C: website, else General, else default.
/// - Unknown: General only (dark safety — DB-only keys keep
///   working tenant-wide; a website-scoped unknown row and
///   an unknown code default are both ignored).
#[must_use]
pub fn resolve_setting(
    key: &str,
    website: &SettingMap,
    general: &SettingMap,
    defaults: &SettingMap,
    dual_read: bool,
) -> Option<String> {
    let from = |map: &SettingMap| map.get(key).cloned();
    match setting_class(key) {
        Some(SettingClass::GeneralOnly) => from(general).or_else(|| from(defaults)),
        Some(SettingClass::WebsiteOnly) => from(website)
            .or_else(|| dual_read.then(|| from(general)).flatten())
            .or_else(|| from(defaults)),
        Some(SettingClass::GeneralDefaultWebsiteOverride) => from(website)
            .or_else(|| from(general))
            .or_else(|| from(defaults)),
        None => from(general),
    }
}

/// Resolve a whole settings map for one website. Keys are the
/// union of all three layers; a key absent from every layer
/// that may supply it stays absent (never fabricated).
#[must_use]
pub fn resolve_settings(
    website: &SettingMap,
    general: &SettingMap,
    defaults: &SettingMap,
    dual_read: bool,
) -> SettingMap {
    let mut out = SettingMap::new();
    for key in website.keys().chain(general.keys()).chain(defaults.keys()) {
        if out.contains_key(key) {
            continue;
        }
        if let Some(value) = resolve_setting(key, website, general, defaults, dual_read) {
            out.insert(key.clone(), value);
        }
    }
    out
}
