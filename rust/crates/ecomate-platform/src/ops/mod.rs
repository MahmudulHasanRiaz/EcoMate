//! ops module (wave 5 lane C sweep). Router = route table.
//! Node routes: 4 (inventory routes.csv, main 69d487c).
//! Role gates from Node controllers; DB legs honest 501 unless
//! noted in SAAS-SWEEP-COVERAGE.md. Never fake a response.

// Pure rules golden-tested; SQL legs consume them next slice.
#[allow(dead_code)]
pub(crate) mod dto;
mod handlers;
mod repo;

use axum::Router;
use axum::routing::get;

use crate::state::PlatformState;

/// ops router (4 routes).
pub fn router(state: PlatformState) -> Router {
    Router::new()
        .route("/api/health", get(handlers::health))
        .route("/api/metrics", get(handlers::read_np))
        .route("/api/metrics/overview", get(handlers::read_np))
        .route("/api/search", get(handlers::search))
        .with_state(state)
}
