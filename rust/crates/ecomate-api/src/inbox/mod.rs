//! Unified Inbox HTTP module (Batch 3 lane A). Route table mirrors
//! Node `InboxController` (main `69d487c`); coverage + remaining
//! routes: rust/INBOX-COVERAGE.md. Guard chain (feature
//! `admin_unified_inbox`, roles, permissions) runs in middleware.

pub(crate) mod chat_upload;
mod collect_summary;
pub(crate) mod customer_identity;
pub(crate) mod customer_profile;
mod dto;
mod handlers;
mod handlers_channels;
mod handlers_collect;
mod handlers_config;
mod handlers_ops;
mod handlers_send;
mod handlers_wave24;
mod handlers_write;
mod repo;
mod repo_config;
mod repo_list;
mod repo_write;
mod service;

use std::sync::Arc;

use axum::Router;
use axum::routing::{delete, get, patch, post};

pub use dto::InboxActor;

/// Bridge for inbox_extra (internal console + public website +
/// webhooks, wave 8): same handlers/repo the admin surface uses,
/// called with a fabricated tenant context (system tenant /
/// visitor tenant) exactly as Node reuses InboxService there.
pub mod bridge {
    pub use super::dto::{
        ListConversationsQuery, PostMessageDto, SavedReplyDto, StartConversationDto,
        UpdateConversationDto,
    };
    pub use super::handlers::{list_channels, overview, set_website, wire_attachments};
    pub use super::handlers_channels::{connect_intent, start_conversation};
    pub use super::handlers_config::{
        create_saved_reply, delete_saved_reply, list_saved_replies, list_tags, update_saved_reply,
    };
    pub use super::handlers_ops::{get_conversation, list_conversations, list_messages};
    pub use super::handlers_send::post_message;
    pub use super::handlers_write::update_conversation;
    pub use super::repo_list::lock_client_message;
    pub use super::repo_write::{record_conversation_event, stamp_actor_kind};
}
pub(crate) use customer_identity::auto_link_by_phone;
pub(crate) use customer_profile::{
    spawn_meta_profile_enrichment, store_customer_profile, valid_profile_picture_url,
    visitor_profile_picture,
};
pub(crate) use handlers::website_chat_entitled;
pub use handlers::{EnqueueFn, InboxState, PublishFn};
pub use service::{InboxService, ResumePage, SocketSend};

/// Admin inbox routes (41). Webhooks/OAuth/public-website/internal
/// routes belong to the channels lane (43 more of 82).
pub fn router(state: Arc<InboxState>) -> Router {
    Router::new()
        .route("/api/inbox/overview", get(handlers::overview))
        .route("/api/inbox/products", get(handlers::products))
        .route("/api/inbox/channels", get(handlers::list_channels))
        .route(
            "/api/inbox/channels/website/enable",
            post(|s, c| handlers::set_website(s, c, true)),
        )
        .route(
            "/api/inbox/channels/website/disable",
            post(|s, c| handlers::set_website(s, c, false)),
        )
        .route(
            "/api/inbox/channels/entities",
            get(handlers_channels::list_channel_entities)
                .post(handlers_channels::create_channel_entity),
        )
        .route(
            "/api/inbox/channels/connections/{id}/entity",
            patch(handlers_channels::link_connection_entity),
        )
        .route(
            "/api/inbox/channels/connections/{id}",
            delete(handlers_wave24::disconnect_connection),
        )
        .route(
            "/api/inbox/realtime-ticket",
            post(handlers::realtime_ticket),
        )
        .route(
            "/api/inbox/channels/{channel}/connect-intent",
            post(handlers_channels::connect_intent),
        )
        .route(
            "/api/inbox/channels/whatsapp/embedded-signup",
            post(handlers_wave24::whatsapp_embedded_signup),
        )
        .route(
            "/api/inbox/staff-candidates",
            get(handlers_channels::staff_candidates),
        )
        .route(
            "/api/inbox/staff-performance",
            get(handlers_config::staff_performance),
        )
        .route(
            "/api/inbox/analytics-config",
            get(handlers_config::get_analytics_config)
                .put(handlers_config::put_analytics_config),
        )
        .route(
            "/api/inbox/staff-performance/conversations",
            get(handlers_config::staff_performance_conversations),
        )
        .route("/api/inbox/tags", get(handlers_config::list_tags))
        .route(
            "/api/inbox/saved-replies",
            get(handlers_config::list_saved_replies).post(handlers_config::create_saved_reply),
        )
        .route(
            "/api/inbox/saved-replies/{id}",
            patch(handlers_config::update_saved_reply).delete(handlers_config::delete_saved_reply),
        )
        .route(
            "/api/inbox/auto-reply-rules",
            get(handlers_config::list_auto_reply_rules)
                .post(handlers_config::create_auto_reply_rule),
        )
        .route(
            "/api/inbox/auto-reply-rules/{id}",
            patch(handlers_config::update_auto_reply_rule)
                .delete(handlers_config::delete_auto_reply_rule),
        )
        .route(
            "/api/inbox/conversations",
            get(handlers_ops::list_conversations),
        )
        .route(
            "/api/inbox/conversations/bulk",
            post(handlers_write::bulk_conversations),
        )
        .route(
            "/api/inbox/conversations/start",
            post(handlers_channels::start_conversation),
        )
        .route(
            "/api/inbox/conversations/{id}",
            get(handlers_ops::get_conversation).patch(handlers_write::update_conversation),
        )
        .route(
            "/api/inbox/conversations/{id}/messages",
            get(handlers_ops::list_messages).post(handlers_send::post_message),
        )
        .route(
            "/api/inbox/conversations/{id}/upload",
            post(handlers_wave24::staff_upload),
        )
        .route(
            "/api/inbox/conversations/{id}/messages/{messageId}/media",
            post(handlers_write::set_message_media_status),
        )
        .route(
            "/api/inbox/conversations/{id}/messages/{messageId}/reactions",
            post(handlers_write::react_to_message),
        )
        .route(
            "/api/inbox/conversations/{id}/messages/{messageId}",
            patch(handlers_write::edit_message).delete(handlers_write::delete_message),
        )
        .route(
            "/api/inbox/conversations/{id}/typing",
            post(handlers_write::send_typing),
        )
        .route(
            "/api/inbox/conversations/{id}/handover",
            post(handlers_write::handover),
        )
        .route(
            "/api/inbox/customer-search",
            get(customer_identity::customer_search),
        )
        .route(
            "/api/inbox/conversations/{id}/customer",
            get(customer_identity::get_customer),
        )
        .route(
            "/api/inbox/conversations/{id}/customer/link",
            post(customer_identity::link_customer).delete(customer_identity::unlink_customer),
        )
        .route(
            "/api/inbox/conversations/{id}/collect",
            post(handlers_collect::collect_from_message),
        )
        .route(
            "/api/inbox/conversations/{id}/tags",
            post(handlers_config::add_conversation_tag),
        )
        .route(
            "/api/inbox/conversations/{id}/tags/{tagId}",
            delete(handlers_config::remove_conversation_tag),
        )
        .with_state(state)
}
