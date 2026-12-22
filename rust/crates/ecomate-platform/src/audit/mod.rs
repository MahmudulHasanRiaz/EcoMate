//! audit module (wave 5 lane C sweep). Router = route table.
//! Node routes: 3 (inventory routes.csv, main 69d487c).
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

/// audit router (3 routes).
pub fn router(state: PlatformState) -> Router {
    Router::new()
        .route("/api/audit", get(handlers::read_np))
        .route("/api/audit/{id}", get(handlers::read_np))
        .route("/api/audit/export", get(handlers::export_audit))
        .with_state(state)
}
