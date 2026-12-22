//! Axum routers: tenant-api surface, contract-identical to Node.
//! Architecture hard rule: PLAN section 2 (more organized than NestJS,
//! idiomatic Rust, maintenance easy at scale).

/// Crate name, for boot log / metrics labels.
pub const CRATE_NAME: &str = "ecomate-api";

pub mod accounting;
pub mod analytics;
pub mod catalog;
pub mod courier;
pub mod guard;
pub mod hr;
pub mod inbox;
pub mod media;
pub mod orders;
pub mod payments;
pub mod pos;
pub mod realtime;
pub mod settings;
pub mod settlement;
pub mod stock;
pub mod stores;
pub mod tenant_middleware;
pub mod warehouses;
