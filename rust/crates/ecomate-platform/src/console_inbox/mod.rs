//! console_inbox module (wave 5 lane C sweep). Router = route table.
//! Node routes: 26 (inventory routes.csv, main 69d487c).
//! Role gates from Node controllers; DB legs honest 501 unless
//! noted in SAAS-SWEEP-COVERAGE.md. Never fake a response.

// Pure rules golden-tested; SQL legs consume them next slice.
#[allow(dead_code)]
pub(crate) mod dto;
mod handlers;
mod repo;

use axum::Router;
use axum::routing::{delete, get, post};

use crate::state::PlatformState;

/// console_inbox router (26 routes).
pub fn router(state: PlatformState) -> Router {
    Router::new()
        .route("/api/console-inbox/channels", get(handlers::read_np))
        .route(
            "/api/console-inbox/channels/{channel}/connect-intent",
            post(handlers::connect_intent),
        )
        .route(
            "/api/console-inbox/channels/connections/{id}",
            delete(handlers::write_np),
        )
        .route(
            "/api/console-inbox/channels/website/disable",
            post(handlers::write_np),
        )
        .route(
            "/api/console-inbox/channels/website/enable",
            post(handlers::write_np),
        )
        .route("/api/console-inbox/conversations", get(handlers::read_np))
        .route(
            "/api/console-inbox/conversations/{id}",
            get(handlers::read_np).patch(handlers::write_np),
        )
        .route(
            "/api/console-inbox/conversations/{id}/messages",
            get(handlers::read_np).post(handlers::write_np),
        )
        .route(
            "/api/console-inbox/conversations/start",
            post(handlers::write_np),
        )
        .route("/api/console-inbox/overview", get(handlers::read_np))
        .route(
            "/api/console-inbox/saved-replies",
            get(handlers::read_np).post(handlers::write_np),
        )
        .route(
            "/api/console-inbox/saved-replies/{id}",
            delete(handlers::write_np).patch(handlers::write_np),
        )
        .route(
            "/api/console-inbox/staff-candidates",
            get(handlers::read_np),
        )
        .route(
            "/api/console-inbox/tags",
            get(handlers::read_np).post(handlers::write_np),
        )
        .route(
            "/api/console-inbox/tags/{id}",
            delete(handlers::write_np).patch(handlers::write_np),
        )
        .route(
            "/api/public/live-chat/conversations",
            post(handlers::public_np),
        )
        .route(
            "/api/public/live-chat/conversations/{id}/messages",
            get(handlers::public_np).post(handlers::public_np),
        )
        .route(
            "/api/public/live-chat/conversations/{id}/profile",
            post(handlers::public_np),
        )
        .route("/api/public/live-chat/status", get(handlers::public_np))
        .with_state(state)
}
