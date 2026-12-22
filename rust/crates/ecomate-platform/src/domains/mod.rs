//! domains module (wave 5 lane C sweep). Router = route table.
//! Node routes: 13 (inventory routes.csv, main 69d487c).
//! Role gates from Node controllers; DB legs honest 501 unless
//! noted in SAAS-SWEEP-COVERAGE.md. Never fake a response.

// Pure rules golden-tested; SQL legs consume them next slice.
#[allow(dead_code)]
pub(crate) mod dto;
mod handlers;
mod repo;

use axum::Router;
use axum::routing::{delete, get, patch, post};

use crate::state::PlatformState;

/// domains router (13 routes).
pub fn router(state: PlatformState) -> Router {
    Router::new()
        .route(
            "/api/domains/config",
            get(handlers::read_np).patch(handlers::super_np),
        )
        .route("/api/domains/tenants", get(handlers::read_np))
        .route(
            "/api/domains/tenants/{id}/recheck",
            post(handlers::recheck_np),
        )
        .route("/api/internal/domain-probe", get(handlers::internal_np))
        .route("/api/internal/domain-redirect", get(handlers::internal_np))
        .route(
            "/api/internal/tenants/{tenantId}/domains",
            get(handlers::internal_np).post(handlers::internal_np),
        )
        .route(
            "/api/internal/tenants/{tenantId}/domains/{domainId}",
            delete(handlers::internal_np),
        )
        .route(
            "/api/internal/tenants/{tenantId}/domains/{domainId}/main",
            post(handlers::internal_np),
        )
        .route(
            "/api/internal/tenants/{tenantId}/domains/{domainId}/recheck",
            post(handlers::internal_np),
        )
        .route(
            "/api/internal/tenants/{tenantId}/domains/{domainId}/redirect",
            patch(handlers::internal_np),
        )
        .route("/api/internal/tls/allow", get(handlers::internal_np))
        .with_state(state)
}
