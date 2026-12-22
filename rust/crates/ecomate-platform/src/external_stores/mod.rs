//! external_stores module. Node routes: 5 (inventory
//! routes.csv, main 69d487c). Internal service-token surface:
//! resolve/claim/release/status/sync-report implemented with
//! real SQL (Node external-stores.service + drizzle shapes).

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
            post(handlers::release),
        )
        .route(
            "/api/internal/external-stores/{storeId}/status",
            post(handlers::update_status),
        )
        .route(
            "/api/internal/external-stores/{storeId}/sync-report",
            post(handlers::sync_report),
        )
        .route("/api/internal/external-stores/claim", post(handlers::claim))
        .route(
            "/api/internal/external-stores/resolve",
            get(handlers::resolve),
        )
        .with_state(state)
}
