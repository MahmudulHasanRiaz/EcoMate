//! Pure business logic per module, no IO, golden-testable. Mirror Node module boundaries 1:1.
//!
//! Batch 0 scaffold stub. Implementation lands module by module
//! with golden parity ticks (PLAN section 3/11); no behaviour yet.

/// Crate name, for boot log / metrics labels.
pub const CRATE_NAME: &str = "ecomate-domain";

pub mod tenancy;
