//! Operators module. Node users: 14 routes.
//! Wave 24 lane B: all 11 former unconditional 501 mounts now
//! run Node guards; DB legs implemented, central Better Auth
//! legs are named conditional 501 (see handlers_write).

mod dto;
mod handlers;
mod handlers_write;
mod repo;
mod repo_write;

use axum::Router;
use axum::routing::{delete, get, post};

use crate::state::PlatformState;

/// Operators router.
pub fn router(state: PlatformState) -> Router {
    Router::new()
        .route("/api/users/roles", get(handlers::roles))
        .route(
            "/api/users",
            get(handlers::list_operators).post(handlers_write::create_user),
        )
        .route("/api/users/invites", get(handlers_write::list_invites))
        .route("/api/users/invite", post(handlers_write::invite_user))
        .route(
            "/api/users/invite/accept",
            post(handlers_write::accept_invite),
        )
        .route(
            "/api/users/invites/{id}",
            delete(handlers_write::revoke_invite),
        )
        .route(
            "/api/users/{id}",
            get(handlers::detail_operator)
                .patch(handlers_write::update_user)
                .delete(handlers_write::delete_user),
        )
        .route(
            "/api/users/{id}/reset-password",
            post(handlers_write::reset_password),
        )
        .route("/api/users/{id}/mfa/reset", post(handlers_write::reset_mfa))
        .route(
            "/api/users/{id}/sessions",
            get(handlers_write::list_sessions),
        )
        .route(
            "/api/users/{id}/sessions/{sessionId}",
            delete(handlers_write::revoke_session),
        )
        .with_state(state)
}
