//! Node `tenancy` routes (wave13 sweep B, 1/2 real).
//! resolve reads the in-memory TenantRegistry snapshot (state
//! carries it beside db — coordinator wires the same registry
//! the tenant middleware uses); registry refresh = honest 501
//! (TenantRegistrySyncService/platform poll seam absent).
mod dto;
mod handlers;
mod repo;
use axum::{
    Router,
    routing::{get, post},
};
use handlers as h;
pub use handlers::TenancyState;
pub fn routes(state: TenancyState) -> Router {
    Router::new()
        // POST InternalRegistryController::refresh
        // (@Public @SkipTenant, PlatformServiceTokenGuard upstream)
        .route("/api/internal/tenants/registry/refresh", post(h::refresh))
        // GET TenantResolveController::resolve (@Public @SkipTenant)
        .route("/api/tenants/resolve", get(h::resolve))
        .with_state(state)
}
