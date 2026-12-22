//! Inbox join/send operations (viewer-lock join, validated send),
//! split from handler registration. Node parity details in
//! inbox_handlers module docs.

use std::sync::{Arc, Mutex};

use serde_json::{Value, json};
use socketioxide::SocketIo;
use socketioxide::extract::SocketRef;

use crate::gateway::{
    GatewayState, InboxSession, broadcast_viewer, emit_presence, track_join, track_leave,
};
use crate::inbox_handlers::{body_string, release_viewer, staff_name};
use crate::rooms;
use crate::seams::SendInput;
use crate::ticket::{InboxActor, InboxTicket};
use crate::timefmt::{iso8601_millis, now_ms};

pub async fn join_conversation(
    socket: &SocketRef,
    io: &SocketIo,
    state: &GatewayState,
    ticket: &InboxTicket,
    session: &Arc<Mutex<InboxSession>>,
    sid: &str,
    body: &Value,
) -> Value {
    if ticket.actor != InboxActor::Admin {
        return json!({ "ok": false, "error": "forbidden" });
    }
    let conv = body_string(body, "conversationId");
    if conv.is_empty() {
        return json!({ "ok": false, "error": "conversation_required" });
    }
    let asserted = match &state.seams.assert_conversation {
        Some(f) => f((ticket.tenant_id.clone(), conv.clone())).await.is_ok(),
        None => false,
    };
    if !asserted {
        return json!({ "ok": false, "error": "not_found" });
    }
    let force = body.get("force").and_then(Value::as_bool) == Some(true);
    let can_force = ticket.has_permission("manage_channels_inbox");
    let user_id = ticket.user_id.as_deref().unwrap_or_default();
    let name = staff_name(state, &ticket.tenant_id, user_id).await;
    if let Err(viewer) =
        state
            .viewers
            .try_acquire(&ticket.tenant_id, &conv, user_id, &name, now_ms())
    {
        if !force || !can_force {
            return json!({ "ok": false, "error": "locked", "viewer": viewer });
        }
        let evicted =
            state
                .viewers
                .force_acquire(&ticket.tenant_id, &conv, user_id, &name, now_ms());
        tracing::warn!(
            tenant = %ticket.tenant_id,
            conversation = %conv,
            "inbox presence lock force-open"
        );
        let _ = evicted;
        if let Some(ns) = io.of(crate::INBOX_NS) {
            let payload = json!({
                "id": now_ms().to_string(),
                "type": "inbox.viewer-evicted",
                "tenantId": ticket.tenant_id,
                "conversationId": conv,
                "by": { "userId": ticket.user_id, "name": name },
                "at": iso8601_millis(now_ms()),
            });
            let _ = ns
                .to(rooms::inbox_conversation_room(&ticket.tenant_id, &conv))
                .emit("inbox.viewer-evicted", &payload)
                .await;
        }
    }
    let previous = session
        .lock()
        .ok()
        .and_then(|s| s.joined_conversation_id.clone());
    if let Some(prev) = previous.filter(|p| p != &conv) {
        release_viewer(io, state, ticket, &prev).await;
        socket.leave(rooms::inbox_conversation_room(&ticket.tenant_id, &prev));
        track_leave(state, &ticket.tenant_id, &prev, sid);
        emit_presence(io, state, &ticket.tenant_id, &prev).await;
    }
    if let Ok(mut s) = session.lock() {
        s.joined_conversation_id = Some(conv.clone());
    }
    socket.join(rooms::inbox_conversation_room(&ticket.tenant_id, &conv));
    track_join(state, &ticket.tenant_id, &conv, sid, ticket.actor);
    emit_presence(io, state, &ticket.tenant_id, &conv).await;
    let viewer = state.viewers.viewer_for(&ticket.tenant_id, &conv, now_ms());
    broadcast_viewer(io, &ticket.tenant_id, &conv, viewer).await;
    json!({ "ok": true })
}

pub async fn send_message(
    state: &GatewayState,
    ticket: &InboxTicket,
    session: &Arc<Mutex<InboxSession>>,
    body: &Value,
) -> Value {
    let allowed = session
        .lock()
        .map(|mut s| s.allow_send(now_ms()))
        .unwrap_or(false);
    if !allowed {
        return json!({ "ok": false, "error": "rate_limited" });
    }
    let text = body_string(body, "body").trim().to_owned();
    let attachment = body
        .get("attachment")
        .filter(|a| a.is_object() && a.as_object().is_some_and(|o| !o.is_empty()))
        .cloned();
    let catalog_ids: Option<Vec<String>> = body
        .get("catalogProductIds")
        .and_then(Value::as_array)
        .map(|items| {
            items
                .iter()
                .filter_map(|v| v.as_str().filter(|s| !s.is_empty()).map(str::to_owned))
                .collect()
        });
    let has_catalog =
        ticket.actor == InboxActor::Admin && catalog_ids.as_ref().is_some_and(|c| !c.is_empty());
    if text.is_empty() && attachment.is_none() && !has_catalog {
        return json!({ "ok": false, "error": "empty_message" });
    }
    let joined = session
        .lock()
        .ok()
        .and_then(|s| s.joined_conversation_id.clone());
    let conversation_id = match ticket.actor {
        InboxActor::Visitor => match &ticket.conversation_id {
            Some(conv) => conv.clone(),
            None => return json!({ "ok": false, "error": "forbidden" }),
        },
        InboxActor::Admin => {
            if !ticket.has_permission("create_inbox") {
                return json!({ "ok": false, "error": "forbidden" });
            }
            let from_body = body_string(body, "conversationId");
            let conv = if from_body.is_empty() {
                joined.unwrap_or_default()
            } else {
                from_body
            };
            if conv.is_empty() {
                return json!({ "ok": false, "error": "conversation_required" });
            }
            conv
        }
    };
    let input = SendInput {
        tenant_id: ticket.tenant_id.clone(),
        actor: ticket.actor.as_str().to_owned(),
        user_id: ticket.user_id.clone(),
        conversation_id: conversation_id.clone(),
        body: text,
        direction: if body_string(body, "kind") == "note" {
            "INTERNAL_NOTE".to_owned()
        } else {
            "OUTBOUND".to_owned()
        },
        client_message_id: {
            let v = body_string(body, "clientMessageId");
            if v.is_empty() { None } else { Some(v) }
        },
        reply_to_message_id: {
            let v = body_string(body, "replyToMessageId");
            if v.is_empty() { None } else { Some(v) }
        },
        attachment,
        catalog_product_ids: catalog_ids,
    };
    let result = match &state.seams.send {
        Some(f) => f(input).await,
        None => Err("send seam unavailable".to_owned()),
    };
    match result {
        Ok(message) => json!({ "ok": true, "message": message }),
        Err(detail) => {
            // Never swallow: socket sends bypass the HTTP access
            // log. Ids + reason only, never the message body.
            tracing::warn!(
                tenant = %ticket.tenant_id,
                actor = ticket.actor.as_str(),
                conversation = %conversation_id,
                detail = %detail,
                "inbox socket send failed"
            );
            let truncated: String = detail.chars().take(300).collect();
            json!({ "ok": false, "error": truncated })
        }
    }
}
