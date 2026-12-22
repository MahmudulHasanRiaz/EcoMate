//! balances module (wave 5 lane C sweep). Router = route table.
//! Node routes: 10 (inventory routes.csv, main 69d487c).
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

/// balances router (10 routes).
pub fn router(state: PlatformState) -> Router {
    Router::new()
        .route("/api/email-balance/overview", get(handlers::read_np))
        .route("/api/sms-balance/overview", get(handlers::read_np))
        .route("/api/tenants/{id}/email-balance", get(handlers::read_np))
        .route(
            "/api/tenants/{id}/email-balance/adjust",
            post(handlers::write_np),
        )
        .route(
            "/api/tenants/{id}/email-topups",
            get(handlers::read_np).post(handlers::write_np),
        )
        .route("/api/tenants/{id}/sms-balance", get(handlers::read_np))
        .route(
            "/api/tenants/{id}/sms-balance/adjust",
            post(handlers::write_np),
        )
        .route(
            "/api/tenants/{id}/sms-topups",
            get(handlers::read_np).post(handlers::write_np),
        )
        .with_state(state)
}
