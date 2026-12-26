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
        .route("/api/auth/me/sessions", get(handlers::my_sessions))
        .route(
            "/api/auth/me/sessions/revoke",
            post(handlers::revoke_session),
        )
        .route(
            "/api/auth/me/sessions/revoke-others",
            post(handlers::revoke_other_sessions),
        )
        .route(
            "/api/auth/me/notifications",
            get(handlers::my_notifications),
        )
        .with_state(state)
}
