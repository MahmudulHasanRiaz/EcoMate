//! external_stores module (wave 5 lane C sweep). Router = route table.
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

/// external_stores router (5 routes).
pub fn router(state: PlatformState) -> Router {
    Router::new()
        .route(
            "/api/internal/external-stores/{storeId}/release",
            post(handlers::internal_np),
        )
        .route(
            "/api/internal/external-stores/{storeId}/status",
            post(handlers::internal_np),
        )
        .route(
            "/api/internal/external-stores/{storeId}/sync-report",
            post(handlers::internal_np),
        )
        .route(
            "/api/internal/external-stores/claim",
            post(handlers::internal_np),
        )
        .route(
            "/api/internal/external-stores/resolve",
            get(handlers::internal_np),
        )
        .with_state(state)
}
