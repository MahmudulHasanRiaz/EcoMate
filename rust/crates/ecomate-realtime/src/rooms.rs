//! Node room names and event routing (main `69d487c`:
//! `inbox-events.service.ts` roomsFor, `tenant-events.service.ts`).
//!
//! Rooms are derived only from verified tickets / server-side event
//! fields, never from client-supplied ids. Internal notes never
//! reach visitor (conversation) rooms.

use serde_json::Value;

/// Tenant-wide staff room: `tenant:{tenantId}`.
pub fn tenant_room(tenant_id: &str) -> String {
    format!("tenant:{tenant_id}")
}

/// Tenant topic room: `tenant:{tenantId}:topic:{topic}`.
pub fn tenant_topic_room(tenant_id: &str, topic: &str) -> String {
    format!("tenant:{tenant_id}:topic:{topic}")
}

/// Inbox admin room: `tenant:{tenantId}:admin`.
pub fn inbox_admin_room(tenant_id: &str) -> String {
    format!("tenant:{tenant_id}:admin")
}

/// Inbox conversation room:
/// `tenant:{tenantId}:conversation:{conversationId}`.
pub fn inbox_conversation_room(tenant_id: &str, conversation_id: &str) -> String {
    format!("tenant:{tenant_id}:conversation:{conversation_id}")
}

/// Rooms an inbox event publishes to (Node `roomsFor`, plus one
/// deliberate widening): message events go to the conversation room
/// unless internal-note or conversation-less (admin room);
/// `internal` events stay admin; typing/presence/read/reaction with
/// a conversation go to its room; message-updated goes to the
/// conversation room AND the admin room so a sender who could not
/// join the conversation room (viewer lock held by another staff
/// member) still receives the QUEUED -> SENT/FAILED settle patch
/// instantly instead of waiting for a refetch poll (internal-note
/// updates already returned admin-only above, so no note body can
/// reach a visitor room through this branch); everything else
/// admin. Empty tenantId routes nowhere (fail closed).
pub fn inbox_event_rooms(event: &Value) -> Vec<String> {
    let tenant_id = event
        .get("tenantId")
        .and_then(Value::as_str)
        .unwrap_or_default();
    if tenant_id.is_empty() {
        return Vec::new();
    }
    let kind = event
        .get("type")
        .and_then(Value::as_str)
        .unwrap_or_default();
    let conversation_id = event.get("conversationId").and_then(Value::as_str);
    if kind == "inbox.message" {
        let direction = event
            .get("message")
            .and_then(|m| m.get("direction"))
            .and_then(Value::as_str);
        return match conversation_id {
            Some(conv) if direction != Some("INTERNAL_NOTE") => {
                vec![inbox_conversation_room(tenant_id, conv)]
            }
            _ => vec![inbox_admin_room(tenant_id)],
        };
    }
    if event.get("internal").and_then(Value::as_bool) == Some(true) {
        return vec![inbox_admin_room(tenant_id)];
    }
    if kind == "inbox.message-updated"
        && let Some(conv) = conversation_id
    {
        return vec![
            inbox_conversation_room(tenant_id, conv),
            inbox_admin_room(tenant_id),
        ];
    }
    if matches!(
        kind,
        "inbox.typing" | "inbox.presence" | "inbox.read" | "inbox.reaction"
    ) && let Some(conv) = conversation_id
    {
        return vec![inbox_conversation_room(tenant_id, conv)];
    }
    vec![inbox_admin_room(tenant_id)]
}

#[cfg(test)]
#[allow(clippy::panic, clippy::expect_used, clippy::unwrap_used)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn room_names_match_node() {
        assert_eq!(tenant_room("t1"), "tenant:t1");
        assert_eq!(tenant_topic_room("t1", "orders"), "tenant:t1:topic:orders");
        assert_eq!(inbox_admin_room("t1"), "tenant:t1:admin");
        assert_eq!(
            inbox_conversation_room("t1", "c1"),
            "tenant:t1:conversation:c1"
        );
    }

    #[test]
    fn internal_notes_never_reach_conversation_room() {
        let note = json!({"type":"inbox.message","tenantId":"t1","conversationId":"c1","message":{"direction":"INTERNAL_NOTE"}});
        assert_eq!(inbox_event_rooms(&note), vec!["tenant:t1:admin"]);
        let msg = json!({"type":"inbox.message","tenantId":"t1","conversationId":"c1","message":{"direction":"OUTBOUND"}});
        assert_eq!(inbox_event_rooms(&msg), vec!["tenant:t1:conversation:c1"]);
        let typing = json!({"type":"inbox.typing","tenantId":"t1","conversationId":"c1"});
        assert_eq!(
            inbox_event_rooms(&typing),
            vec!["tenant:t1:conversation:c1"]
        );
        // Settle patches reach the admin room too (sender may not
        // hold the conversation-room viewer lock); internal-note
        // updates stay admin-only, never the visitor room.
        let settled =
            json!({"type":"inbox.message-updated","tenantId":"t1","conversationId":"c1","status":"SENT"});
        assert_eq!(
            inbox_event_rooms(&settled),
            vec!["tenant:t1:conversation:c1", "tenant:t1:admin"]
        );
        let note = json!({"type":"inbox.message-updated","tenantId":"t1","conversationId":"c1","internal":true});
        assert_eq!(inbox_event_rooms(&note), vec!["tenant:t1:admin"]);
        let updated = json!({"type":"inbox.updated","tenantId":"t1","conversationId":"c1"});
        assert_eq!(inbox_event_rooms(&updated), vec!["tenant:t1:admin"]);
        assert!(inbox_event_rooms(&json!({"type":"inbox.updated"})).is_empty());
    }
}
