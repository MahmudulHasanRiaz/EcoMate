//! Typed settings errors; messages Node-exact where Node has one.

use thiserror::Error;

/// Settings domain errors.
#[derive(Debug, Error, PartialEq, Eq)]
pub enum SettingsError {
    /// Landing slug shape (landing-pages.service validateSlug).
    #[error("Slug must be lowercase alphanumeric with dashes only")]
    InvalidSlug,
    /// Landing create requires both.
    #[error("Page title and URL slug are both required")]
    TitleSlugRequired,
    /// Landing update empty title.
    #[error("Page title must not be empty")]
    TitleEmpty,
    /// Landing slug conflict (409 in Node).
    #[error("Slug \"{0}\" is already in use")]
    SlugConflict(String),
    /// Landing page missing (404).
    #[error("Landing page not found")]
    LandingNotFound,
    /// CMS page missing (404).
    #[error("Page not found")]
    CmsNotFound,
    /// CMS page inactive on public slug route (404).
    #[error("Page is not active")]
    CmsInactive,
    /// SMTP test recipient missing (smtp-settings.controller).
    #[error("No recipient for the test email — pass \"to\" or sign in with an email address")]
    SmtpRecipientMissing,
    /// Block-settings field below Node DTO minimum.
    #[error("{field} must not be less than {min}")]
    BelowMinimum {
        /// DTO field name.
        field: &'static str,
        /// Minimum value.
        min: i64,
    },
    /// Block-settings enum field outside Node allowlist.
    #[error("{field} must be one of the following values: {allowed}")]
    NotInAllowlist {
        /// DTO field name.
        field: &'static str,
        /// Comma-joined allowlist.
        allowed: &'static str,
    },
    /// Setting key not in the allowlist registry
    /// (registry.rs; dark until census/soak closes).
    #[error("Unknown setting key \"{0}\"")]
    UnknownSettingKey(String),
    /// Allowlisted key written at the wrong scope: class B
    /// at General scope or class A at website scope.
    #[error("Setting key \"{key}\" cannot be written at {scope} scope")]
    SettingKeyWrongScope {
        /// Offending key.
        key: String,
        /// Scope label (general/website).
        scope: &'static str,
    },
    /// Block-settings string too long.
    #[error("{field} must be shorter than or equal to {max} characters")]
    TooLong {
        /// DTO field name.
        field: &'static str,
        /// Max length.
        max: usize,
    },
}
