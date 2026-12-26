//! Plans module. Node plans: 10 routes (8 console + 2 public).
//! Wave 24 lane B: all 8 former unconditional 501 mounts
//! implemented (apply refresh push = named non-fatal seam).

pub(crate) mod catalogue;
mod dto;
mod handlers;
mod handlers_public;
mod handlers_write;
mod logic;
pub(crate) mod pricing;
mod pricing_validate;
mod repo;
mod repo_write;

use axum::Router;
use axum::routing::{get, post};

use crate::state::PlatformState;

/// Plans router.
pub fn router(state: PlatformState) -> Router {
    Router::new()
        .route(
            "/api/plans",
            get(handlers::list_plans).post(handlers_write::create_plan),
        )
        .route(
            "/api/plans/{id}",
            get(handlers::detail_plan).patch(handlers_write::update_plan),
        )
        .route(
            "/api/plans/{id}/versions",
            post(handlers_write::add_version),
        )
        .route(
            "/api/plans/{id}/archive",
            post(handlers_write::archive_plan),
        )
        .route(
            "/api/plans/{id}/restore",
            post(handlers_write::restore_plan),
        )
        .route(
            "/api/plans/{id}/versions/{versionId}/apply",
            post(handlers_write::apply_version),
        )
        .route(
            "/api/plans/{id}/versions/{versionId}/set-default",
            post(handlers_write::set_default),
        )
        .route("/api/public/plans", get(handlers_public::public_plans))
        .route("/api/public/add-ons", get(handlers_public::public_add_ons))
        .with_state(state)
}
