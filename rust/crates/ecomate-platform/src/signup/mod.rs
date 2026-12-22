//! signup module. Router = route table (Node routes: 7, all
//! public). All mounts implemented (wave 28 lane 1): create,
//! verify, subdomain-availability, status, coupon/validate,
//! resend, retry. Named seams in handlers.rs (central auth,
//! provisioning kick, Redis rate-limit sharing).

pub(crate) mod dto;
mod handlers;
mod mail;
mod protect;
mod repo;

use axum::Router;
use axum::routing::{get, post};

use crate::state::PlatformState;

/// signup router (7 routes).
pub fn router(state: PlatformState) -> Router {
    Router::new()
        .route("/api/public/signup", post(handlers::create))
        .route(
            "/api/public/signup/coupon/validate",
            post(handlers::validate_coupon_quote),
        )
        .route("/api/public/signup/resend", post(handlers::resend))
        .route("/api/public/signup/retry", post(handlers::retry))
        .route("/api/public/signup/status", get(handlers::status))
        .route(
            "/api/public/signup/subdomain-availability",
            get(handlers::subdomain_availability),
        )
        .route("/api/public/signup/verify", get(handlers::verify_token))
        .with_state(state)
}
