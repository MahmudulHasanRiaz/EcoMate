//! leads module (wave 5 lane C sweep). Router = route table.
//! Node routes: 19 (inventory routes.csv, main 69d487c).
//! Role gates from Node controllers; DB legs honest 501 unless
//! noted in SAAS-SWEEP-COVERAGE.md. Never fake a response.

// Pure rules golden-tested; SQL legs consume them next slice.
#[allow(dead_code)]
pub(crate) mod dto;
mod handlers;
mod repo;

use axum::Router;
use axum::routing::{get, patch, post};

use crate::state::PlatformState;

/// leads router (19 routes).
pub fn router(state: PlatformState) -> Router {
    Router::new()
        .route("/api/ad-dispatch/{id}/retry", post(handlers::write_np))
        .route("/api/ad-dispatch/leads/{leadId}", get(handlers::read_np))
        .route("/api/ad-dispatch/process", post(handlers::write_np))
        .route("/api/leads", get(handlers::read_np))
        .route("/api/leads/{id}", get(handlers::read_np))
        .route("/api/leads/{id}/assign", patch(handlers::write_np))
        .route(
            "/api/leads/{id}/claim",
            get(handlers::read_np).post(handlers::write_np),
        )
        .route("/api/leads/{id}/claim-request", post(handlers::write_np))
        .route("/api/leads/{id}/claim/force-open", post(handlers::write_np))
        .route("/api/leads/{id}/claim/heartbeat", post(handlers::write_np))
        .route("/api/leads/{id}/claim/release", post(handlers::write_np))
        .route("/api/leads/{id}/convert", post(handlers::write_np))
        .route("/api/leads/{id}/follow-up", patch(handlers::write_np))
        .route("/api/leads/{id}/notes", patch(handlers::write_np))
        .route("/api/leads/{id}/status", patch(handlers::write_np))
        .route("/api/leads/assignees", get(handlers::read_np))
        .route("/api/leads/export", get(handlers::read_np))
        .route("/api/public/leads", post(handlers::public_np))
        .with_state(state)
}
