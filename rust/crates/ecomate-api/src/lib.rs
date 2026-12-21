//! Axum routers: tenant-api surface, contract-identical to Node.
//!
//! Batch 0 scaffold stub. Implementation lands module by module
//! with golden parity ticks (PLAN section 3/11); no behaviour yet.

/// Crate name, for boot log / metrics labels.
pub const CRATE_NAME: &str = "ecomate-api";

pub mod tenant_middleware;
