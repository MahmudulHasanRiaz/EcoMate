//! content module (wave 5 lane C sweep). Router = route table.
//! Node routes: 40 (inventory routes.csv, main 69d487c).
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

/// content router (40 routes).
pub fn router(state: PlatformState) -> Router {
    Router::new()
        .route("/api/blog", get(handlers::read_np).post(handlers::write_np))
        .route(
            "/api/blog/{id}",
            delete(handlers::write_np)
                .get(handlers::read_np)
                .patch(handlers::write_np),
        )
        .route(
            "/api/blog/categories",
            get(handlers::read_np).post(handlers::write_np),
        )
        .route(
            "/api/blog/categories/{id}",
            delete(handlers::write_np).patch(handlers::write_np),
        )
        .route(
            "/api/blog/tags",
            get(handlers::read_np).post(handlers::write_np),
        )
        .route(
            "/api/blog/tags/{id}",
            delete(handlers::write_np).patch(handlers::write_np),
        )
        .route(
            "/api/case-studies",
            get(handlers::read_np).post(handlers::write_np),
        )
        .route(
            "/api/case-studies/{id}",
            delete(handlers::write_np)
                .get(handlers::read_np)
                .patch(handlers::write_np),
        )
        .route(
            "/api/client-reviews",
            get(handlers::read_np).post(handlers::write_np),
        )
        .route(
            "/api/client-reviews/{id}",
            delete(handlers::write_np)
                .get(handlers::read_np)
                .patch(handlers::write_np),
        )
        .route("/api/landing-cache/purge", post(handlers::write_np))
        .route(
            "/api/landing-content",
            get(handlers::read_np).post(handlers::write_np),
        )
        .route(
            "/api/landing-content/{id}",
            delete(handlers::write_np).patch(handlers::write_np),
        )
        .route(
            "/api/landing-content/{id}/publish",
            post(handlers::write_np),
        )
        .route(
            "/api/landing-content/{id}/restore/{revisionId}",
            post(handlers::write_np),
        )
        .route(
            "/api/landing-content/{id}/revisions",
            get(handlers::read_np),
        )
        .route("/api/landing-content/health", get(handlers::read_np))
        .route("/api/public/blog", get(handlers::public_np))
        .route("/api/public/blog/{slug}", get(handlers::public_np))
        .route("/api/public/blog/categories", get(handlers::public_np))
        .route("/api/public/case-studies", get(handlers::public_np))
        .route("/api/public/case-studies/{slug}", get(handlers::public_np))
        .route("/api/public/client-reviews", get(handlers::public_np))
        .route("/api/public/landing-content", get(handlers::public_np))
        .route(
            "/api/public/landing-content/legal/{doc}",
            get(handlers::public_np),
        )
        .with_state(state)
}
