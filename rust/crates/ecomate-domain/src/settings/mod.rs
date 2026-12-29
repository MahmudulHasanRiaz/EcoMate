//! Settings pure logic: secret redaction/masking, config-truth
//! family gating, branding/login normalization, slug rules.
//! Node: system-settings/settings/smtp-settings/auth-settings/
//! block-settings/landing-pages/cms-pages/feed.

pub mod delivery;
pub mod errors;
pub mod model;
pub mod registry;
pub mod rules;
pub mod template_release;
#[cfg(test)]
mod tests;
pub mod theme_document;
pub mod theme_schema_generated;

pub use delivery::{
    DELIVERY_NOT_CONFIGURED_MESSAGE, DELIVERY_SETTING_KEYS, LAST_DELIVERY_RATE_MESSAGE,
    confirmed_delivery_config, delivery_amount, delivery_configured, district_charges_map,
    is_delivery_setting_key, option_removal_blocked, validate_delivery_setting_value,
    zone_removal_blocked,
};
pub use errors::SettingsError;
pub use model::{
    AuthProviderView, BrandDisplay, LoginMethod, LoginMethods, MASKED_CLIENT_SECRET, PageStatus,
    SMTP_PASS_MASK, SettingClass, SettingFamilyEntitlements, SettingMap, SettingScope,
    SmtpPublicView,
};
pub use registry::{
    GENERAL_ONLY_KEYS, MODULE_KEYS, OVERRIDE_KEYS, WEBSITE_ONLY_KEYS, is_allowlisted_setting_key,
    resolve_setting, resolve_settings, setting_class, validate_setting_write,
    validate_setting_writes,
};
pub use rules::{
    auth_provider_view, auth_secret_should_persist, brand_color, brand_display,
    is_secret_setting_key, normalize_login_methods, parse_smtp_port, redact_secret_settings,
    sanitize_smtp_error, should_persist_setting, smtp_byo_complete, social_providers,
    strip_unentitled_families, validate_block_minimum, validate_landing_create,
    validate_landing_slug, validate_wp_mode,
};
pub use template_release::{
    CatalogTemplate, MAX_DELTA_CSS_KIB_GZIP, MAX_DELTA_JS_KIB_GZIP, ReleaseStatus,
    TEMPLATE_CATALOG, UpdatePolicy, candidate_document, candidate_preview_target, catalog_json,
    catalog_template, catalog_template_by_id, parse_semver, sign_candidate_preview_token,
    update_policy, validate_publish, verify_candidate_preview_token,
};
pub use theme_document::{
    SettingKind, THEME_DOCUMENT_DRAFT_KEY, THEME_DOCUMENT_KEY, THEME_DOCUMENT_REVISIONS_KEY,
    contrast_ratio as theme_contrast_ratio, default_theme_document, migrate_homepage_sections,
    section_def, sign_preview_token, validate_theme_document, verify_preview_token,
};
pub use theme_schema_generated::{
    MAX_BLOCKS, MAX_DOCUMENT_BYTES, MAX_REVISIONS, MAX_SECTIONS, SECTION_DEFS,
};
