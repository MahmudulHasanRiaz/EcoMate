//! Operators module (Batch 5 lane A). Node users: 14 routes.
//! PORTED: GET roles (names), GET list, GET detail.
//! REGISTERED 501: create/update/delete, reset-password, mfa/reset,
//! sessions list/revoke, invite family.

mod dto;
mod handlers;
mod repo;

use axum::Router;
use axum::routing::{delete, get, post};

use crate::state::PlatformState;

/// Operators router.
pub fn router(state: PlatformState) -> Router {
    Router::new()
        .route("/api/users/roles", get(handlers::roles))
        .route(
            "/api/users",
            get(handlers::list_operators).post(handlers::not_ported),
        )
        .route("/api/users/invites", get(handlers::not_ported))
        .route("/api/users/invite", post(handlers::not_ported))
        .route("/api/users/invite/accept", post(handlers::not_ported))
        .route("/api/users/invites/{id}", delete(handlers::not_ported))
        .route(
            "/api/users/{id}",
            get(handlers::detail_operator)
                .patch(handlers::not_ported)
                .delete(handlers::not_ported),
        )
        .route("/api/users/{id}/reset-password", post(handlers::not_ported))
        .route("/api/users/{id}/mfa/reset", post(handlers::not_ported))
        .route("/api/users/{id}/sessions", get(handlers::not_ported))
        .route(
            "/api/users/{id}/sessions/{sessionId}",
            delete(handlers::not_ported),
        )
        .with_state(state)
}
