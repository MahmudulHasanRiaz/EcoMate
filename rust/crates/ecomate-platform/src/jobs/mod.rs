//! jobs module (wave 5 lane C sweep). Router = route table.
//! Node routes: 5 (inventory routes.csv, main 69d487c).
//! Role gates from Node controllers; DB legs honest 501 unless
//! noted in SAAS-SWEEP-COVERAGE.md. Never fake a response.

// Pure rules golden-tested; SQL legs consume them next slice.
#[allow(dead_code)]
pub(crate) mod dto;
mod handlers;
mod repo;

use axum::Router;
use axum::routing::{get, post};

use crate::state::PlatformState;

/// jobs router (5 routes).
pub fn router(state: PlatformState) -> Router {
    Router::new()
        .route("/api/jobs", get(handlers::read_np))
        .route("/api/jobs/{name}/run", post(handlers::write_np))
        .route("/api/jobs/all/run", post(handlers::write_np))
        .route("/api/jobs/tls-health", get(handlers::read_np))
        .route("/api/jobs/tls-health/run", post(handlers::write_np))
        .with_state(state)
}
