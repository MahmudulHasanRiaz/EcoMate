//! Per-tenant feature overrides (Boss 2026-12-25): console
//! toggle for every catalogue feature on one tenant, applied
//! last in the entitlement union so disabled hides + 403s even
//! plan/add-on features and enabled grants beyond the plan.
//! Storage is a `PlatformSetting` row per tenant (dto.rs) — no
//! new table, no DDL. Enforcement points: registry snapshot
//! (internal/repo.rs, feeds tenant-api guard + entitlements),
//! internal entitlements view (internal/writes.rs), and the
//! custom-domain feature gates (domains/repo.rs,
//! tenants/repo_domains.rs).

pub(crate) mod dto;
mod handlers;
pub(crate) mod repo;

use axum::Router;
use axum::routing::get;

use crate::state::PlatformState;

/// Tenant-features router (2 routes).
pub fn router(state: PlatformState) -> Router {
    Router::new()
        .route(
            "/api/tenants/{id}/features",
            get(handlers::get_tenant_features).put(handlers::put_tenant_features),
        )
        .with_state(state)
}
