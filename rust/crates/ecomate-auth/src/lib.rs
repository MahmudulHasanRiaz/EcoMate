//! Better Auth-compatible sessions/OTP/TOTP/OAuth. Riskiest module,
//! PLAN section 6, cutover last. Wire formats pinned from the real
//! better-auth 1.7.30 dist in the Batch 6 spike (AUTH-FORMATS.md).

pub mod formats;

/// Crate name, for boot log / metrics labels.
pub const CRATE_NAME: &str = "ecomate-auth";
