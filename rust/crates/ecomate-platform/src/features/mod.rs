//! features module. Router = route table (5 Node routes).
//! Reads READ_ROLES, mutations WRITE_ROLES; real SQL legs in
//! repo.rs through the PlatformState audit tx.

pub(crate) mod dto;
mod handlers;
mod repo;

use axum::Router;
use axum::routing::{get, post};

use crate::state::PlatformState;

/// features router (5 routes). `bulk-kind` is registered before
/// `{key}`-shaped POSTs so it can never be read as a feature key.
pub fn router(state: PlatformState) -> Router {
    Router::new()
        .route("/api/features", get(handlers::list_features))
        .route("/api/features/bulk-kind", post(handlers::bulk_kind))
        .route(
            "/api/features/{key}",
            get(handlers::detail_feature).patch(handlers::update_feature),
        )
        .route(
            "/api/features/{key}/convert-to-addon",
            post(handlers::convert_to_addon),
        )
        .with_state(state)
}
