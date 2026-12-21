//! Money (exact decimal / poisha), ids, time rules, typed errors,
//! pagination, validation, config. Batch 1 fills these in with golden tests.

pub mod config;
pub mod error;
pub mod money;

/// Crate name, for boot log / metrics labels.
pub const CRATE_NAME: &str = "ecomate-core";
