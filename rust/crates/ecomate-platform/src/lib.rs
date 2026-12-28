//! Axum routers: saas-api / console surface, contract-identical to
//! Node (apps/platform-api, 380 routes / 31 modules).
//! Architecture hard rule: PLAN section 2 (more organized than
//! NestJS, idiomatic Rust, maintenance easy at scale).
//!
//! Batch 5 lane A: tenants, plans, subscriptions (billing 34),
//! settings, operators (users), internal. Wave 5 lane C sweep:
//! pricing (46, split out of the old billing skeleton — billing
//! routes live in subscriptions, no overlap), content, console
//! inbox, media, leads, plan changes, domains, signup, balances,
//! usage, features, external stores, jobs, auth-me, own-tracking,
//! audit, ops. All 380 Node saas-api routes registered, plus
//! tenant_features (per-tenant feature toggles, Boss 2026-12-25,
//! no Node counterpart); DB legs honest
//! 501 unless coverage docs say ported. Every DB access goes
//! through audit-mandatory `with_platform`; secrets never selected.

mod audit;
mod auth_me;
mod balances;
mod console_inbox;
mod content;
mod domains;
mod error;
mod external_stores;
mod features;
mod internal;
mod jobs;
mod leads;
mod lots;
mod media;
mod metered;
mod notifications;
mod operator;
mod operators;
mod ops;
mod own_tracking;
mod plan_changes;
mod plans;
mod pricing;
mod proxy;
mod rowjson;
mod settings;
mod signup;
mod state;
mod subscriptions;
mod tenant_features;
pub(crate) mod tenants;
mod usage;
mod websites;

use axum::Router;

pub use error::{ApiError, HandlerResult};
pub use operator::{OperatorContext, READ_ROLES, SUPERADMIN_ONLY, WRITE_ROLES};
pub use settings::mfa::{gate_allows as mfa_gate_allows, load_policy_system as load_mfa_policy};
pub use state::{AuditSink, PlatformState, durable_audit_sink};
pub use usage::spawn_usage_refresh;

/// Crate name, for boot log / metrics labels.
pub const CRATE_NAME: &str = "ecomate-platform";

/// Aggregate saas-api router (380 Node routes + tenant_features).
/// Session guard lane inserts `OperatorContext` extension;
/// internal routes check `x-platform-service-token` themselves.
pub fn router(state: PlatformState) -> Router {
    Router::new()
        .merge(tenants::router(state.clone()))
        .merge(tenant_features::router(state.clone()))
        .merge(plans::router(state.clone()))
        .merge(subscriptions::router(state.clone()))
        .merge(pricing::router(state.clone()))
        .merge(settings::router(state.clone()))
        .merge(operators::router(state.clone()))
        .merge(internal::router(state.clone()))
        .merge(content::router(state.clone()))
        .merge(console_inbox::router(state.clone()))
        .merge(media::router(state.clone()))
        .merge(leads::router(state.clone()))
        .merge(plan_changes::router(state.clone()))
        .merge(domains::router(state.clone()))
        .merge(signup::router(state.clone()))
        .merge(balances::router(state.clone()))
        .merge(usage::router(state.clone()))
        .merge(features::router(state.clone()))
        .merge(external_stores::router(state.clone()))
        .merge(jobs::router(state.clone()))
        .merge(auth_me::router(state.clone()))
        .merge(own_tracking::router(state.clone()))
        .merge(audit::router(state.clone()))
        .merge(notifications::router(state.clone()))
        .merge(ops::router(state.clone()))
        .merge(websites::router(state))
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]
mod tests {
    use std::sync::Arc;
    use std::time::Duration;

    use ecomate_db::{DbKind, DbPool, PoolConfig};

    use super::*;

    /// Full route assembly must not panic on duplicate/conflicting
    /// routes (axum matchit panics at construction).
    #[tokio::test]
    async fn router_assembles_all_modules() {
        let db = DbPool::connect_lazy(PoolConfig {
            kind: DbKind::Platform,
            url: "postgres://u:p@localhost:5432/ecomate_platform".to_string(),
            max_connections: 1,
            prewarm: 0,
            idle_timeout: Duration::from_secs(60),
            acquire_timeout: Duration::from_secs(1),
            statement_timeout: Duration::from_secs(30),
            lock_timeout: Duration::from_secs(5),
            idle_in_transaction_timeout: Duration::from_secs(60),
        })
        .expect("lazy pool");
        let _router = router(PlatformState {
            db: Arc::new(db),
            audit: None,
            internal_token: Arc::from(""),
        });
    }
}
