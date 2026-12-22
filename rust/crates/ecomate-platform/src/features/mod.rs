//! features module (wave 5 lane C sweep). Router = route table.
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

/// features router (5 routes).
pub fn router(state: PlatformState) -> Router {
    Router::new()
        .route("/api/features", get(handlers::list_features))
        .route(
            "/api/features/{key}",
            get(handlers::read_np).patch(handlers::write_np),
        )
        .route(
            "/api/features/{key}/convert-to-addon",
            post(handlers::write_np),
        )
        .route("/api/features/bulk-kind", post(handlers::write_np))
        .with_state(state)
}
