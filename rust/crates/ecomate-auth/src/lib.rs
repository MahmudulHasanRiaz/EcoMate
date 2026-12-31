//! Better Auth-compatible central identity service. Riskiest module,
//! PLAN section 6, cutover last. Wire formats pinned from the real
//! better-auth 1.7.30 dist (AUTH-FORMATS.md); design AUTH-DESIGN.md.
//! Architecture hard rule: PLAN section 2.

pub mod abuse;
pub mod config;
pub mod cookies;
pub mod errors;
pub mod formats;
pub mod handoff;
pub mod http;
pub mod http_account;
pub mod http_internal;
pub mod impersonation_issue;
pub mod http_oauth;
pub mod mfa;
pub mod model;
pub mod oauth;
pub mod oauth_provider;
pub mod oauth_rsa;
pub mod oauth_settings;
pub mod origin;
pub mod otp;
pub mod pages;
pub mod repo;
pub mod repo_oauth;
pub mod repo_two_factor;
pub mod service;
pub mod signup;
pub mod two_factor;

/// Crate name, for boot log / metrics labels.
pub const CRATE_NAME: &str = "ecomate-auth";

pub mod account_link;
pub mod account_tokens;
pub mod admin;
pub mod admin_session;
pub mod admin_users;
pub mod http_account_link;
pub mod http_admin;
pub mod http_org;
pub mod http_org_invite;
pub mod oauth_account_http;
pub mod org_access;
pub mod repo_account;
pub mod repo_admin;
pub mod repo_internal;
pub mod repo_org;
#[cfg(test)]
#[allow(clippy::panic, clippy::expect_used, clippy::unwrap_used)]
mod tests;
pub mod two_factor_otp;

#[cfg(test)]
#[allow(clippy::panic, clippy::expect_used, clippy::unwrap_used)]
mod account_tests;
