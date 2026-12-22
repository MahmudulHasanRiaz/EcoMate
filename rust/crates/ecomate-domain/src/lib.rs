//! Pure business logic per bounded-context module, no IO, golden-testable.
//! Architecture hard rule: PLAN section 2 (more organized than NestJS,
//! idiomatic Rust, maintenance easy at scale).

/// Crate name, for boot log / metrics labels.
pub const CRATE_NAME: &str = "ecomate-domain";

pub mod accounting;
pub mod analytics;
pub mod billing;
pub mod catalog;
pub mod courier;
pub mod hr;
pub mod inbox;
pub mod marketing;
pub mod media;
pub mod migration;
pub mod orders;
pub mod payments;
pub mod pos;
pub mod returns;
pub mod settings;
pub mod settlement;
pub mod stock;
pub mod stores;
pub mod tenancy;
pub mod tracking;
