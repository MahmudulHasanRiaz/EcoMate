//! Node `internal/provisioning` routes (7/7): bootstrap,
//! rollback, export legs, purge, owner password reset.
mod bootstrap;
mod central;
mod dto;
mod handlers;
mod media;
mod repo;
use axum::{Router, routing::post};
use handlers as h;
pub use handlers::{ProvisioningState, QueuePurger};
pub fn routes(state: ProvisioningState) -> Router {
    Router::new()
        .route("/api/internal/provisioning", post(h::provision))
        .route("/api/internal/provisioning/rollback", post(h::rollback))
        .route("/api/internal/provisioning/export", post(h::export_data))
        .route(
            "/api/internal/provisioning/export/manifest",
            post(h::export_manifest),
        )
        .route(
            "/api/internal/provisioning/export/chunk",
            post(h::export_chunk),
        )
        .route("/api/internal/provisioning/purge", post(h::purge))
        .route(
            "/api/internal/provisioning/owner-password-reset",
            post(h::owner_password_reset),
        )
        .with_state(state)
}
