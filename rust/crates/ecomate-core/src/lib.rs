//! Money (exact decimal / poisha), ids, time rules, typed errors,
//! pagination, validation, config, observability (PLAN section 9).

pub mod config;
pub mod ddl_guard;
pub mod error;
pub mod mfa_policy;
pub mod money;
pub mod observability;
pub mod perf;
pub mod phone;
pub mod user_activity;

/// Crate name, for boot log / metrics labels.
pub const CRATE_NAME: &str = "ecomate-core";
