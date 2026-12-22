//! Better Auth-compatible central identity service. Riskiest module,
//! PLAN section 6, cutover last. Wire formats pinned from the real
//! better-auth 1.7.30 dist (AUTH-FORMATS.md); design AUTH-DESIGN.md.
//! Architecture hard rule: PLAN section 2.

pub mod abuse;
pub mod config;
pub mod cookies;
pub mod errors;
pub mod formats;
pub mod http;
pub mod model;
pub mod otp;
pub mod repo;
pub mod service;

/// Crate name, for boot log / metrics labels.
pub const CRATE_NAME: &str = "ecomate-auth";

#[cfg(test)]
#[allow(clippy::panic, clippy::expect_used, clippy::unwrap_used)]
mod tests;
