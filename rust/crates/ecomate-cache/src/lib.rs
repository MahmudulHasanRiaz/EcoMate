//! Redis cache + pub/sub, versioned-key invalidation (never SCAN), rate limits. PLAN section 5.
//!
//! Batch 0 scaffold stub. Implementation lands module by module
//! with golden parity ticks (PLAN section 3/11); no behaviour yet.

/// Crate name, for boot log / metrics labels.
pub const CRATE_NAME: &str = "ecomate-cache";
