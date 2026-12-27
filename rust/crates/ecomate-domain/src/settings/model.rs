//! Settings value types. Node: system-settings/settings/
//! smtp-settings/auth-settings/block-settings + landing-pages/
//! cms-pages/feed (82 routes with media sibling).

use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;

/// SystemSetting key/value map (all values strings in Node).
pub type SettingMap = BTreeMap<String, String>;

/// Mask returned instead of a stored OAuth client secret
/// (auth-settings.service MASKED_CLIENT_SECRET = bullet x8).
/// Upsert treats it as "unchanged", never persists it.
pub const MASKED_CLIENT_SECRET: &str = "••••••••";

/// Historical smtp_pass mask in system-settings dump.
pub const SMTP_PASS_MASK: &str = "********";

/// Login methods offered on tenant admin login
/// (system-settings loginMethods normalization).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LoginMethods {
    /// Password sign-in enabled.
    pub password: bool,
    /// Email OTP enabled.
    pub email_otp: bool,
    /// Phone OTP offered (stored on AND SMS gateway usable).
    pub phone_otp: bool,
    /// Default method; always an enabled one.
    pub default: LoginMethod,
}

/// One login method.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum LoginMethod {
    /// Password.
    Password,
    /// Email OTP.
    EmailOtp,
    /// Phone OTP.
    PhoneOtp,
}

impl Default for LoginMethods {
    fn default() -> Self {
        Self {
            password: true,
            email_otp: true,
            phone_otp: false,
            default: LoginMethod::Password,
        }
    }
}

/// Storefront header brand display mode (store_systems[0].display).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum BrandDisplay {
    /// Name only (default).
    Name,
    /// Logo only.
    Logo,
    /// Name + logo.
    #[serde(rename = "name+logo")]
    NameLogo,
}

/// Feature entitlements gating setting families in the generic dump.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct SettingFamilyEntitlements {
    /// smtp_server add-on.
    pub smtp_server: bool,
    /// s3_storage add-on.
    pub s3_storage: bool,
    /// admin_price_tags add-on.
    pub admin_price_tags: bool,
}

/// Public SMTP view: decrypted password NEVER leaves the service;
/// presence is `has_password` only (smtp-settings.service).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SmtpPublicView {
    /// Mode string as stored (e.g. platform/byo; Node-owned).
    pub mode: String,
    /// SMTP host, absent when unconfigured (config truth: hidden).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub host: Option<String>,
    /// SMTP port.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub port: Option<u16>,
    /// Username.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub username: Option<String>,
    /// A password is stored (never the password itself).
    pub has_password: bool,
}

/// Public auth-provider row: secret masked, presence flagged.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AuthProviderView {
    /// Provider name (google/github/facebook/...).
    pub provider: String,
    /// Enabled flag.
    pub is_enabled: bool,
    /// Decrypted client id (Node returns it), empty when unset.
    pub client_id: String,
    /// Mask when a secret is stored, empty otherwise. Never plaintext.
    pub client_secret: String,
    /// A secret is stored.
    pub has_client_secret: bool,
}

/// Landing page publish state.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum PageStatus {
    /// Draft (preview only).
    Draft,
    /// Published (public slug route).
    Published,
}

/// Setting-key class for Multiple EcoMate Website
/// (registry.rs): where a key may live.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum SettingClass {
    /// Class A: tenant-wide General scope only.
    GeneralOnly,
    /// Class B: per-website scope only.
    WebsiteOnly,
    /// Class C: General row is the default, website row
    /// overrides it whole-blob.
    GeneralDefaultWebsiteOverride,
}

impl SettingClass {
    /// Inventory class letter (A/B/C).
    #[must_use]
    pub fn code(self) -> char {
        match self {
            Self::GeneralOnly => 'A',
            Self::WebsiteOnly => 'B',
            Self::GeneralDefaultWebsiteOverride => 'C',
        }
    }
}

/// Scope a setting write targets.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum SettingScope {
    /// Tenant-wide General settings.
    General,
    /// One EcoMate Website's settings.
    Website,
}

impl SettingScope {
    /// Stable label for error messages.
    #[must_use]
    pub fn label(self) -> &'static str {
        match self {
            Self::General => "general",
            Self::Website => "website",
        }
    }
}
