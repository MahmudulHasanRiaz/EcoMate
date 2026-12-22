//! Inbox extra routes (wave 8): internal console-inbox (23),
//! public website chat (11), provider webhooks + OAuth (9).
//! Node: InboxInternalController, InboxPublicController,
//! InboxWebhooksController (main 69d487c). Wave 24: visitor
//! upload + catalog-order legs ported (order-create = named
//! conditional 501 seam); OAuth provider exchange honest 501.

mod dto;
mod handlers;
mod handlers_wave24;
mod handlers_webhook;
mod repo;

use std::sync::Arc;

use axum::Router;
use axum::routing::{delete, get, post};

use crate::inbox::InboxState;
use handlers as h;
use handlers_webhook as w;

/// Node-identical route table for inbox extra (43 routes).
pub fn routes(state: Arc<InboxState>) -> Router {
    Router::new()
        // OAuth (provider exchange legs honest 501)
        .route("/api/inbox/oauth/{p1}/callback", get(w::oauth_callback))
        .route(
            "/api/inbox/oauth/whatsapp/connect",
            get(w::whatsapp_connect),
        )
        .route(
            "/api/inbox/oauth/whatsapp/connect/redirect",
            get(w::whatsapp_connect_redirect),
        )
        .route(
            "/api/inbox/oauth/whatsapp/embedded-signup",
            post(w::whatsapp_embedded_signup),
        )
        // Public website chat
        .route("/api/inbox/public/website/status", get(h::public_status))
        .route(
            "/api/inbox/public/website/conversations",
            post(h::public_start),
        )
        .route(
            "/api/inbox/public/website/conversations/{p1}/profile",
            post(h::public_profile),
        )
        .route(
            "/api/inbox/public/website/conversations/{p1}/messages",
            get(h::public_messages).post(h::public_send),
        )
        .route(
            "/api/inbox/public/website/conversations/{p1}/messages/{p2}",
            delete(h::public_delete).patch(h::public_edit),
        )
        .route(
            "/api/inbox/public/website/conversations/{p1}/messages/{p2}/reactions",
            post(h::public_react),
        )
        .route(
            "/api/inbox/public/website/conversations/{p1}/upload",
            post(handlers_wave24::visitor_upload),
        )
        .route(
            "/api/inbox/public/website/conversations/{p1}/catalog-order",
            post(handlers_wave24::visitor_catalog_order),
        )
        .route(
            "/api/inbox/public/website/conversations/{p1}/realtime-ticket",
            post(h::public_realtime_ticket),
        )
        // Internal console inbox (operator)
        .route(
            "/api/internal/console-inbox/overview",
            get(h::internal_overview),
        )
        .route(
            "/api/internal/console-inbox/channels",
            get(h::internal_channels),
        )
        .route(
            "/api/internal/console-inbox/channels/{p1}/connect-intent",
            post(h::internal_connect_intent),
        )
        .route(
            "/api/internal/console-inbox/channels/connections/{p1}",
            delete(h::internal_disconnect),
        )
        .route(
            "/api/internal/console-inbox/channels/website/disable",
            post(h::internal_disable_website),
        )
        .route(
            "/api/internal/console-inbox/channels/website/enable",
            post(h::internal_enable_website),
        )
        .route(
            "/api/internal/console-inbox/conversations",
            get(h::internal_list_conversations),
        )
        .route(
            "/api/internal/console-inbox/conversations/start",
            post(h::internal_start_conversation),
        )
        .route(
            "/api/internal/console-inbox/conversations/{p1}",
            get(h::internal_get_conversation).patch(h::internal_update_conversation),
        )
        .route(
            "/api/internal/console-inbox/conversations/{p1}/messages",
            get(h::internal_list_messages).post(h::internal_post_message),
        )
        .route("/api/internal/console-inbox/tags", get(h::internal_tags))
        .route(
            "/api/internal/console-inbox/saved-replies",
            get(h::internal_list_saved_replies).post(h::internal_create_saved_reply),
        )
        .route(
            "/api/internal/console-inbox/saved-replies/{p1}",
            delete(h::internal_delete_saved_reply).patch(h::internal_update_saved_reply),
        )
        .route(
            "/api/internal/console-inbox/staff-candidates",
            get(h::internal_staff_candidates),
        )
        // Internal visitor proxy
        .route(
            "/api/internal/console-inbox/public/status",
            get(h::internal_public_status),
        )
        .route(
            "/api/internal/console-inbox/public/conversations",
            post(h::internal_public_start),
        )
        .route(
            "/api/internal/console-inbox/public/conversations/{p1}/profile",
            post(h::internal_public_profile),
        )
        .route(
            "/api/internal/console-inbox/public/conversations/{p1}/messages",
            get(h::internal_public_messages).post(h::internal_public_send),
        )
        // Provider webhooks (raw body signature-verified)
        .route(
            "/api/webhooks/inbox/meta",
            get(w::verify_meta).post(w::meta_events),
        )
        .route("/api/webhooks/inbox/tiktok", post(w::tiktok_events))
        .route(
            "/api/webhooks/inbox/whatsapp",
            get(w::verify_whatsapp).post(w::whatsapp_events),
        )
        .with_state(state)
}
