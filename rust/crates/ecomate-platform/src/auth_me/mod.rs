//! auth_me module. Router = route table (4 Node routes).
//! Any authenticated operator incl. READONLY (own profile only).

pub(crate) mod dto;
mod handlers;
mod repo;

use axum::Router;
use axum::routing::{get, post};

use crate::state::PlatformState;

/// auth_me router (4 routes).
pub fn router(state: PlatformState) -> Router {
    Router::new()
        .route("/api/auth/change-password", post(handlers::change_password))
        .route("/api/auth/logout", post(handlers::logout))
        .route("/api/auth/me", get(handlers::me).patch(handlers::update_me))
        .with_state(state)
}
