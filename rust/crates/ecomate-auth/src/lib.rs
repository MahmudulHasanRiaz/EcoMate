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
pub mod http_oauth;
pub mod model;
pub mod oauth;
pub mod oauth_provider;
pub mod oauth_rsa;
pub mod origin;
pub mod otp;
pub mod repo;
pub mod repo_oauth;
pub mod repo_two_factor;
pub mod service;
pub mod signup;
pub mod two_factor;

/// Crate name, for boot log / metrics labels.
pub const CRATE_NAME: &str = "ecomate-auth";

#[cfg(test)]
#[allow(clippy::panic, clippy::expect_used, clippy::unwrap_used)]
mod tests;
