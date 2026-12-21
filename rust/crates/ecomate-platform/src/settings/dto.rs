//! Settings keys (Node settings.drizzle.ts allowlists). Secret keys
//! are NEVER selected by this module's SQL.

/// Non-secret PlatformSetting keys (SQL read/write allowlist).
pub const NON_SECRET_KEYS: [&str; 10] = [
    "landing",
    "trial_defaults",
    "billing_settings",
    "tax",
    "branding",
    "maintenance",
    "organization_limit",
    "retention_settings",
    "saas_smtp",
    "saas_sms",
];

/// True when key may be read via SQL path.
pub fn is_non_secret(key: &str) -> bool {
    NON_SECRET_KEYS.contains(&key)
}
