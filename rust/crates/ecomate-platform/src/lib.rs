//! Axum routers: saas-api / console surface, contract-identical to
//! Node (apps/platform-api, 380 routes / 31 modules).
//! Architecture hard rule: PLAN section 2 (more organized than
//! NestJS, idiomatic Rust, maintenance easy at scale).
//!
//! Batch 5 lane A modules: tenants, plans, subscriptions (billing),
//! settings, operators (users), internal. Every DB access goes
//! through audit-mandatory `with_platform`; secrets never selected.

mod billing;
mod error;
mod internal;
mod operator;
mod operators;
mod plans;
mod settings;
mod state;
mod subscriptions;
mod tenants;

use axum::Router;

pub use error::{ApiError, HandlerResult};
pub use operator::{OperatorContext, READ_ROLES};
pub use state::{AuditSink, PlatformState};

/// Crate name, for boot log / metrics labels.
pub const CRATE_NAME: &str = "ecomate-platform";

/// Aggregate saas-api router for Batch 5 lane A modules.
/// Session guard lane inserts `OperatorContext` extension;
/// internal routes check `x-platform-service-token` themselves.
pub fn router(state: PlatformState) -> Router {
    Router::new()
        .merge(tenants::router(state.clone()))
        .merge(plans::router(state.clone()))
        .merge(subscriptions::router(state.clone()))
        .merge(settings::router(state.clone()))
        .merge(operators::router(state.clone()))
        .merge(internal::router(state))
}
