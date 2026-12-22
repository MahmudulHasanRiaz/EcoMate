//! media module (wave 5 lane C sweep). Router = route table.
//! Node routes: 22 (inventory routes.csv, main 69d487c).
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

/// media router (22 routes).
pub fn router(state: PlatformState) -> Router {
    Router::new()
        .route(
            "/api/media",
            get(handlers::read_np).post(handlers::write_np),
        )
        .route(
            "/api/media/{id}",
            delete(handlers::write_np).get(handlers::read_np),
        )
        .route("/api/media/{id}/move", patch(handlers::write_np))
        .route("/api/media/{id}/rename", patch(handlers::write_np))
        .route("/api/media/{id}/tags", patch(handlers::write_np))
        .route("/api/media/{id}/usage", get(handlers::read_np))
        .route("/api/media/folders", get(handlers::read_np))
        .route("/api/media/from-url", post(handlers::write_np))
        .route("/api/media/stats", get(handlers::read_np))
        .route(
            "/api/media/storage",
            get(handlers::read_np).put(handlers::write_np),
        )
        .route("/api/media/tenants/{tenantId}", get(handlers::read_np))
        .route(
            "/api/media/tenants/{tenantId}/{id}",
            delete(handlers::write_np).get(handlers::read_np),
        )
        .route(
            "/api/media/tenants/{tenantId}/{id}/content",
            get(handlers::read_np),
        )
        .route(
            "/api/media/tenants/{tenantId}/{id}/move",
            patch(handlers::write_np),
        )
        .route(
            "/api/media/tenants/{tenantId}/{id}/rename",
            patch(handlers::write_np),
        )
        .route(
            "/api/media/tenants/{tenantId}/folders",
            get(handlers::read_np),
        )
        .route("/api/public/avatar/{userId}", get(handlers::public_np))
        .route("/api/public/media/{id}", get(handlers::public_np))
        .with_state(state)
}
