//! auth_me module (wave 5 lane C sweep). Router = route table.
//! Node routes: 4 (inventory routes.csv, main 69d487c).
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

/// auth_me router (4 routes).
pub fn router(state: PlatformState) -> Router {
    Router::new()
        .route("/api/auth/change-password", post(handlers::me_write))
        .route("/api/auth/logout", post(handlers::me_write))
        .route("/api/auth/me", get(handlers::me).patch(handlers::me_write))
        .with_state(state)
}
