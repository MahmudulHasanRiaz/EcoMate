//! usage module (wave 5 lane C sweep). Router = route table.
//! Node routes: 6 (inventory routes.csv, main 69d487c).
//! Role gates from Node controllers; DB legs honest 501 unless
//! noted in SAAS-SWEEP-COVERAGE.md. Never fake a response.

// Pure rules golden-tested; SQL legs consume them next slice.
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
        .route("/api/usage/overview", get(handlers::read_np))
        .route("/api/usage/refresh", post(handlers::write_np))
        .route("/api/usage/tenants/{id}", get(handlers::read_np))
        .route(
            "/api/usage/tenants/{id}/overrides/{key}",
            delete(handlers::write_np).put(handlers::write_np),
        )
        .route("/api/usage/tenants/{id}/refresh", post(handlers::write_np))
        .with_state(state)
}
