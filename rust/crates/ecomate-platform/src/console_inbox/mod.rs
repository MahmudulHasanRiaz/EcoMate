//! console_inbox module (wave 15 lane B). Node routes: 26
//! (inventory routes.csv, main 69d487c). Operator 21 proxied to
//! tenant backend after system-tenant ensure; public live-chat
//! 5 proxied to `/internal/console-inbox/public/*` after the
//! per-IP rate limit (Node PUBLIC_LIMITS). See
//! PLATFORM-COVERAGE.md.

pub(crate) mod dto;
mod handlers;
mod repo;

use axum::Router;
use axum::routing::{delete, get, post};

use crate::state::PlatformState;

/// console_inbox router (26 routes).
pub fn router(state: PlatformState) -> Router {
    Router::new()
        .route("/api/console-inbox/channels", get(handlers::channels))
        .route(
            "/api/console-inbox/channels/{channel}/connect-intent",
            post(handlers::connect_intent),
        )
        .route(
            "/api/console-inbox/channels/connections/{id}",
            delete(handlers::disconnect),
        )
        .route(
            "/api/console-inbox/channels/website/disable",
            post(handlers::disable_website),
        )
        .route(
            "/api/console-inbox/channels/website/enable",
            post(handlers::enable_website),
        )
        .route(
            "/api/console-inbox/conversations",
            get(handlers::conversations),
        )
        .route(
            "/api/console-inbox/conversations/{id}",
            get(handlers::conversation).patch(handlers::update_conversation),
        )
        .route(
            "/api/console-inbox/conversations/{id}/messages",
            get(handlers::messages).post(handlers::send_message),
        )
        .route(
            "/api/console-inbox/conversations/start",
            post(handlers::start_conversation),
        )
        .route("/api/console-inbox/overview", get(handlers::overview))
        .route(
            "/api/console-inbox/saved-replies",
            get(handlers::saved_replies).post(handlers::create_saved_reply),
        )
        .route(
            "/api/console-inbox/saved-replies/{id}",
            delete(handlers::delete_saved_reply).patch(handlers::update_saved_reply),
        )
        .route(
            "/api/console-inbox/staff-candidates",
            get(handlers::staff_candidates),
        )
        .route(
            "/api/console-inbox/tags",
            get(handlers::tags).post(handlers::create_tag),
        )
        .route(
            "/api/console-inbox/tags/{id}",
            delete(handlers::delete_tag).patch(handlers::update_tag),
        )
        .route(
            "/api/public/live-chat/conversations",
            post(handlers::public_start),
        )
        .route(
            "/api/public/live-chat/conversations/{id}/messages",
            get(handlers::public_messages).post(handlers::public_post_message),
        )
        .route(
            "/api/public/live-chat/conversations/{id}/profile",
            post(handlers::public_profile),
        )
        .route("/api/public/live-chat/status", get(handlers::public_status))
        .with_state(state)
}
