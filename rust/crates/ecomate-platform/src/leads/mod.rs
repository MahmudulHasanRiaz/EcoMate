//! leads module (wave 5 lane C sweep). Router = route table.
//! Node routes: 19 (inventory routes.csv, main 69d487c).
//! Role gates from Node controllers; DB legs honest 501 unless
//! noted in SAAS-SWEEP-COVERAGE.md. Never fake a response.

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
        .route("/api/leads", get(handlers::list))
        .route("/api/leads/{id}", get(handlers::detail))
        .route("/api/leads/{id}/assign", patch(handlers::assign))
        .route(
            "/api/leads/{id}/claim",
            get(handlers::claim_status).post(handlers::claim),
        )
        .route(
            "/api/leads/{id}/claim-request",
            post(handlers::claim_request),
        )
        .route(
            "/api/leads/{id}/claim/force-open",
            post(handlers::claim_force_open),
        )
        .route(
            "/api/leads/{id}/claim/heartbeat",
            post(handlers::claim_heartbeat),
        )
        .route(
            "/api/leads/{id}/claim/release",
            post(handlers::claim_release),
        )
        .route("/api/leads/{id}/convert", post(handlers::convert))
        .route(
            "/api/leads/{id}/follow-up",
            patch(handlers::update_follow_up),
        )
        .route("/api/leads/{id}/notes", patch(handlers::update_notes))
        .route("/api/leads/{id}/status", patch(handlers::update_status))
        .route("/api/leads/assignees", get(handlers::assignees))
        .route("/api/leads/export", get(handlers::export))
        .route("/api/public/leads", post(handlers::public_create))
        .with_state(state)
}
