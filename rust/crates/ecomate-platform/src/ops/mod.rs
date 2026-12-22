//! ops module. Router = route table (4 Node routes):
//! health / metrics / metrics-overview / search.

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
        .route("/api/metrics", get(handlers::metrics))
        .route("/api/metrics/overview", get(handlers::metrics_overview))
        .route("/api/search", get(handlers::search))
        .with_state(state)
}
