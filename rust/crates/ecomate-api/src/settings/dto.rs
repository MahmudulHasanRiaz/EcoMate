//! Request shapes for validated legs; rest pass through to 501.

use serde::Deserialize;

/// Landing create/update body (title/slug gates real).
#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LandingPageDto {
    /// Page title.
    pub title: Option<String>,
    /// URL slug.
    pub slug: Option<String>,
}

/// SMTP test body.
#[derive(Debug, Default, Deserialize)]
pub struct SmtpTestDto {
    /// Recipient; falls back to signed-in email in Node.
    pub to: Option<String>,
}

/// Auth provider upsert body (mask = unchanged).
#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AuthProviderDto {
    /// Enabled flag.
    pub is_enabled: Option<bool>,
    /// Client id.
    pub client_id: Option<String>,
    /// Client secret or mask.
    pub client_secret: Option<String>,
}

/// Block-settings numeric gates extracted from Node DTO.
#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BlockSettingsDto {
    /// Phone restriction.
    pub phone_order_restriction: Option<RestrictionDto>,
    /// IP restriction.
    pub ip_order_restriction: Option<RestrictionDto>,
    /// Auto-block thresholds.
    pub auto_block: Option<AutoBlockDto>,
    /// WP companion.
    pub wordpress_companion: Option<WpCompanionDto>,
}

/// Restriction triple, all @Min(1).
#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RestrictionDto {
    /// Max orders.
    pub max_orders: Option<f64>,
    /// Window minutes.
    pub time_window_minutes: Option<f64>,
    /// Block minutes.
    pub block_duration_minutes: Option<f64>,
}

/// Auto-block thresholds @Min(1).
#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AutoBlockDto {
    /// Failed login threshold.
    pub failed_login_threshold: Option<f64>,
    /// Failed login window.
    pub failed_login_window_minutes: Option<f64>,
}

/// WP companion nested gates.
#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WpCompanionDto {
    /// Order restriction.
    pub order_restriction: Option<WpRestrictionDto>,
    /// COD ceiling.
    pub cod_ceiling: Option<WpCodCeilingDto>,
}

/// WP restriction: mode allowlist, message/phone length caps.
#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WpRestrictionDto {
    /// global | site_only.
    pub mode: Option<String>,
    /// Max orders @Min(1).
    pub max_orders: Option<f64>,
    /// Window @Min(1).
    pub time_window_minutes: Option<f64>,
    /// Message @MaxLength(500).
    pub message: Option<String>,
    /// Support phone @MaxLength(32).
    pub support_phone: Option<String>,
}

/// WP COD ceiling @Min(0).
#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WpCodCeilingDto {
    /// Max amount.
    pub max_amount: Option<f64>,
}
