//! usage module (6 routes). Wave 28 lane 2: overview, tenant
//! usage and limit-override writes implemented over UsageDaily +
//! TenantLimitOverride; refresh mounts are named conditional 501
//! after validation/SQL (tenant-backend metering recompute seam).

#[allow(dead_code)]
pub(crate) mod dto;
mod handlers;
mod repo;

use axum::Router;
use axum::routing::{delete, get, post};

use crate::state::PlatformState;

/// usage router (6 routes).
pub fn router(state: PlatformState) -> Router {
    Router::new()
        .route("/api/usage/overview", get(handlers::overview))
        .route("/api/usage/refresh", post(handlers::refresh))
        .route("/api/usage/tenants/{id}", get(handlers::tenant_usage))
        .route(
            "/api/usage/tenants/{id}/overrides/{key}",
            delete(handlers::delete_override).put(handlers::put_override),
        )
        .route(
            "/api/usage/tenants/{id}/refresh",
            post(handlers::tenant_refresh),
        )
        .with_state(state)
}
