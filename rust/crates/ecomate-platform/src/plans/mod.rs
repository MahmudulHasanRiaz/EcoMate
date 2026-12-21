//! Plans module (Batch 5 lane A). Node plans module: 10 routes
//! (8 console + 2 public). PORTED: GET list/detail.
//! REGISTERED 501: create, addVersion, update, archive,
//! applyVersion, set-default, public plans/add-ons.

mod dto;
mod handlers;
mod repo;

use axum::Router;
use axum::routing::{get, post};

use crate::state::PlatformState;

/// Plans router.
pub fn router(state: PlatformState) -> Router {
    Router::new()
        .route(
            "/api/plans",
            get(handlers::list_plans).post(handlers::not_ported),
        )
        .route(
            "/api/plans/{id}",
            get(handlers::detail_plan).patch(handlers::not_ported),
        )
        .route("/api/plans/{id}/versions", post(handlers::not_ported))
        .route("/api/plans/{id}/archive", post(handlers::not_ported))
        .route(
            "/api/plans/{id}/versions/{versionId}/apply",
            post(handlers::not_ported),
        )
        .route(
            "/api/plans/{id}/versions/{versionId}/set-default",
            post(handlers::not_ported),
        )
        .route("/api/public/plans", get(handlers::not_ported))
        .route("/api/public/add-ons", get(handlers::not_ported))
        .with_state(state)
}
