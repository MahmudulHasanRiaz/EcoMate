//! Unified Inbox pure logic — port of Node main `69d487c`:
//! channels/statuses (`dto/inbox.dto.ts`), send state machine +
//! postMessage guards (`inbox.service.ts`), content parsing
//! (`inbox-message-content.ts`, `chat-media.ts`), rooms/viewer
//! lock/response-time (`inbox-events.service.ts`). Provider sends,
//! webhooks and OAuth live in the channels/integrations lanes;
//! this module is the contract they share.

mod analytics;
mod errors;
mod model;
mod rules;
mod rules_content;
mod rules_ops;
#[cfg(test)]
mod tests;

pub use analytics::{
    ANALYTICS_CONFIG_KEY, analytics_config_or_default, default_analytics_config,
    normalize_analytics_config,
};
pub use errors::InboxRuleError;
pub use model::{
    AUTO_REPLY_COOLDOWN_MS, ActorKind, Channel, ConnectionStatus, ConversationStatus, Direction,
    MessageStatus, ResponseTimeStats, THREAD_MESSAGE_LIMIT, VIEWER_LOCK_TTL_MS,
};
pub use rules::{
    MessagingWindow, PostContent, can_transition, disconnected_reply_message,
    initial_message_status, js_len, js_slice, messaging_window, validate_delete, validate_edit,
    validate_post_content, validate_reaction,
};
pub use rules_content::{
    content_metadata, parse_attachment, parse_quick_replies, parse_template, rich_preview,
};
pub use rules_ops::{
    ListCursor, ListSort, QueueFilter, ViewerEntry, admin_room, auto_reply_cooling_down,
    base64url_decode, base64url_encode, clean_bulk_ids, clean_keywords, conversation_room,
    decode_cursor, encode_cursor, heartbeat_viewer, match_auto_reply, normalize_start_phone,
    parse_collect_birthday, parse_queue, parse_unread, response_time_stats, rooms_for,
    try_acquire_viewer, typing_throttled, validate_auto_reply, validate_conversation_update,
    validate_handover, waiting_priority,
};
