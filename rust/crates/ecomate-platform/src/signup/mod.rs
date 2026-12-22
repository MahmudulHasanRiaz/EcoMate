//! signup module (wave 5 lane C sweep). Router = route table.
//! Node routes: 7 (inventory routes.csv, main 69d487c).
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

/// signup router (7 routes).
pub fn router(state: PlatformState) -> Router {
    Router::new()
        .route("/api/public/signup", post(handlers::public_np))
        .route(
            "/api/public/signup/coupon/validate",
            post(handlers::public_np),
        )
        .route("/api/public/signup/resend", post(handlers::public_np))
        .route("/api/public/signup/retry", post(handlers::public_np))
        .route("/api/public/signup/status", get(handlers::public_np))
        .route(
            "/api/public/signup/subdomain-availability",
            get(handlers::subdomain_availability),
        )
        .route("/api/public/signup/verify", get(handlers::verify_token))
        .with_state(state)
}
