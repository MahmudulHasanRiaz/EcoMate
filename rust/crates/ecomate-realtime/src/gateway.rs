//! Gateway assembly: handshake middleware (origin + ticket), both
//! namespaces, 15-minute force-disconnect, viewer prune sweep and
//! server-side publish helpers. Node evidence: main `69d487c`
//! `inbox-realtime.gateway.ts` + `tenant-realtime.gateway.ts`.

use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use serde_json::{Value, json};
use socketioxide::SocketIo;
use socketioxide::extract::{SocketRef, TryData};
use socketioxide::handler::ConnectHandler;

use crate::presence::ViewerLocks;
use crate::rooms;
use crate::seams::InboxSeams;
use crate::ticket::{self, InboxActor, TenantTicket};
use crate::timefmt::{iso8601_millis, now_ms};
use crate::{INBOX_NS, RealtimeConfig, TENANT_NS};

/// Shared gateway state (one per process).
pub struct GatewayState {
    /// Signing secret; None fails every handshake closed.
    pub secret: Option<String>,
    /// Force-disconnect age (Node 15min).
    pub max_session: Duration,
    /// DB/service seams for inbox handlers.
    pub seams: InboxSeams,
    /// Viewer presence locks.
    pub viewers: ViewerLocks,
    /// Live conversation-room membership for presence counts:
    /// (tenant, conversation) -> sid -> actor.
    pub room_members: Mutex<HashMap<(String, String), HashMap<String, InboxActor>>>,
}

impl GatewayState {
    fn new(config: &RealtimeConfig, seams: InboxSeams) -> Self {
        Self {
            secret: config.secret.clone(),
            max_session: config.max_session,
            seams,
            viewers: ViewerLocks::new(),
            room_members: Mutex::new(HashMap::new()),
        }
    }

    fn track_join(&self, tenant: &str, conv: &str, sid: &str, actor: InboxActor) {
        if let Ok(mut map) = self.room_members.lock() {
            map.entry((tenant.to_owned(), conv.to_owned()))
                .or_default()
                .insert(sid.to_owned(), actor);
        }
    }

    fn track_leave(&self, tenant: &str, conv: &str, sid: &str) {
        if let Ok(mut map) = self.room_members.lock()
            && let Some(members) = map.get_mut(&(tenant.to_owned(), conv.to_owned()))
        {
            members.remove(sid);
        }
    }

    /// (admins, visitors) currently in the conversation room.
    pub fn presence_counts(&self, tenant: &str, conv: &str) -> (usize, usize) {
        let Ok(map) = self.room_members.lock() else {
            return (0, 0);
        };
        match map.get(&(tenant.to_owned(), conv.to_owned())) {
            Some(members) => (
                members
                    .values()
                    .filter(|a| **a == InboxActor::Admin)
                    .count(),
                members
                    .values()
                    .filter(|a| **a == InboxActor::Visitor)
                    .count(),
            ),
            None => (0, 0),
        }
    }
}

/// Node `sameHostOrigin`: missing Origin/Host passes (non-browser
/// clients still need a ticket); unparseable Origin rejects; host
/// compare is case-insensitive and includes the port.
pub fn same_host_origin(origin: Option<&str>, host: Option<&str>) -> bool {
    let (Some(origin), Some(host)) = (origin, host) else {
        return true;
    };
    // URL host = authority after scheme, before path; strip userinfo.
    let Some(after_scheme) = origin.split("://").nth(1) else {
        return false;
    };
    let authority = after_scheme.split(['/', '?', '#']).next().unwrap_or("");
    let origin_host = authority.rsplit('@').next().unwrap_or("");
    if origin_host.is_empty() {
        return false;
    }
    origin_host.eq_ignore_ascii_case(host)
}

fn handshake_ticket(auth: &Result<Value, impl std::fmt::Debug>) -> String {
    auth.as_ref()
        .ok()
        .and_then(|v| v.get("ticket"))
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_owned()
}

fn origin_allowed(socket: &SocketRef) -> bool {
    let headers = &socket.req_parts().headers;
    let origin = headers.get("origin").and_then(|v| v.to_str().ok());
    let host = headers.get("host").and_then(|v| v.to_str().ok());
    same_host_origin(origin, host)
}

/// Per-socket inbox session data (Node `SocketData`).
#[derive(Default)]
pub struct InboxSession {
    /// Conversation currently joined (admin join / visitor bound).
    pub joined_conversation_id: Option<String>,
    /// Last typing emit (1200ms throttle).
    pub last_typing_at_ms: Option<i64>,
    /// Send timestamps inside the rolling minute (60/min cap).
    pub send_window: Vec<i64>,
}

impl InboxSession {
    /// Node `allowSend`: rolling 60s window, 60 sends max.
    pub fn allow_send(&mut self, now: i64) -> bool {
        self.send_window.retain(|t| now - t < 60_000);
        if self.send_window.len() >= 60 {
            return false;
        }
        self.send_window.push(now);
        true
    }
}

/// Spawn the 15-minute reauth force-disconnect (Node: emit
/// `{ns}.reauth {reason:"session_refresh"}` then disconnect).
fn spawn_reauth_timer(socket: SocketRef, ns: &'static str, after: Duration) {
    tokio::spawn(async move {
        tokio::time::sleep(after).await;
        if socket.connected() {
            let event = if ns == TENANT_NS {
                "tenant.reauth"
            } else {
                "inbox.reauth"
            };
            let _ = socket.emit(event, &json!({ "reason": "session_refresh" }));
            let _ = socket.disconnect();
        }
    });
}

/// Register both namespaces on `io` and start the viewer prune
/// sweep (Node: every 15s, broadcast viewer=null for pruned locks).
pub fn register_namespaces(io: &SocketIo, config: &RealtimeConfig, seams: InboxSeams) {
    let state = Arc::new(GatewayState::new(config, seams));

    // Viewer prune sweep.
    {
        let state = Arc::clone(&state);
        let io = io.clone();
        tokio::spawn(async move {
            let mut tick = tokio::time::interval(Duration::from_secs(15));
            loop {
                tick.tick().await;
                for (tenant, conv) in state.viewers.prune(now_ms()) {
                    broadcast_viewer(&io, &tenant, &conv, None).await;
                }
            }
        });
    }

    // ---- /tenant -------------------------------------------------
    {
        let state = Arc::clone(&state);
        let middleware_state = Arc::clone(&state);
        let handler = move |socket: SocketRef, TryData(auth): TryData<Value>| {
            let state = Arc::clone(&state);
            async move {
                // Middleware already verified; re-verify to recover
                // claims (socketioxide has no socket.data slot
                // without the extensions feature).
                let token = handshake_ticket(&auth);
                let Some(ticket) =
                    ticket::verify_tenant_ticket(state.secret.as_deref(), &token, now_ms())
                else {
                    let _ = socket.disconnect();
                    return;
                };
                connect_tenant(socket, &state, ticket);
            }
        };
        let middleware = move |socket: SocketRef, TryData(auth): TryData<Value>| {
            let state = Arc::clone(&middleware_state);
            async move {
                if !origin_allowed(&socket) {
                    return Err("origin_not_allowed");
                }
                let token = handshake_ticket(&auth);
                match ticket::verify_tenant_ticket(state.secret.as_deref(), &token, now_ms()) {
                    Some(_) => Ok(()),
                    None => Err("invalid_ticket"),
                }
            }
        };
        io.ns(TENANT_NS, handler.with(middleware));
    }

    // ---- /inbox --------------------------------------------------
    {
        let state = Arc::clone(&state);
        let middleware_state = Arc::clone(&state);
        let handler_state = Arc::clone(&state);
        let handler_io = io.clone();
        let handler = move |socket: SocketRef, TryData(auth): TryData<Value>| {
            let state = Arc::clone(&handler_state);
            let io = handler_io.clone();
            async move {
                let token = handshake_ticket(&auth);
                let Some(ticket) =
                    ticket::verify_inbox_ticket(state.secret.as_deref(), &token, now_ms())
                else {
                    let _ = socket.disconnect();
                    return;
                };
                crate::inbox_handlers::connect_inbox(socket, io, state, ticket).await;
            }
        };
        let middleware = move |socket: SocketRef, TryData(auth): TryData<Value>| {
            let state = Arc::clone(&middleware_state);
            async move {
                if !origin_allowed(&socket) {
                    return Err("origin_not_allowed");
                }
                let token = handshake_ticket(&auth);
                match ticket::verify_inbox_ticket(state.secret.as_deref(), &token, now_ms()) {
                    Some(_) => Ok(()),
                    None => Err("invalid_ticket"),
                }
            }
        };
        let _ = state;
        io.ns(INBOX_NS, handler.with(middleware));
    }
}

fn connect_tenant(socket: SocketRef, state: &GatewayState, ticket: TenantTicket) {
    let mut rooms = vec![rooms::tenant_room(&ticket.tenant_id)];
    rooms.extend(
        ticket
            .topics
            .iter()
            .map(|topic| rooms::tenant_topic_room(&ticket.tenant_id, topic)),
    );
    socket.join(rooms);
    spawn_reauth_timer(socket.clone(), TENANT_NS, state.max_session);
    let _ = socket.emit(
        "tenant.ready",
        &json!({
            "topics": ticket.topics,
            // No connectionStateRecovery in socketioxide: always
            // false; clients refetch on reconnect (Node design).
            "recovered": false,
            "serverTime": iso8601_millis(now_ms()),
        }),
    );
}

/// Broadcast `inbox.viewer` to the admin room (Node broadcastViewer).
pub async fn broadcast_viewer(
    io: &SocketIo,
    tenant_id: &str,
    conversation_id: &str,
    viewer: Option<crate::presence::ConversationViewer>,
) {
    let Some(ns) = io.of(INBOX_NS) else { return };
    let payload = json!({
        "id": uuid::Uuid::new_v4().to_string(),
        "type": "inbox.viewer",
        "tenantId": tenant_id,
        "conversationId": conversation_id,
        "viewer": viewer,
        "at": iso8601_millis(now_ms()),
    });
    // BroadcastOperators::emit is async; always await (spike lesson).
    let _ = ns
        .to(rooms::inbox_admin_room(tenant_id))
        .emit("inbox.viewer", &payload)
        .await;
}

/// Publish an inbox event to its Node rooms (roomsFor). Adds
/// `id`/`at` when absent (Node publish). Fail-closed: no tenantId
/// routes nowhere. Never throws into the business write.
pub async fn publish_inbox_event(io: &SocketIo, mut event: Value) {
    let rooms = rooms::inbox_event_rooms(&event);
    if rooms.is_empty() {
        return;
    }
    if let Some(obj) = event.as_object_mut() {
        obj.entry("id")
            .or_insert_with(|| json!(uuid::Uuid::new_v4().to_string()));
        obj.entry("at")
            .or_insert_with(|| json!(iso8601_millis(now_ms())));
    }
    let kind = event
        .get("type")
        .and_then(Value::as_str)
        .unwrap_or("inbox.updated")
        .to_owned();
    let Some(ns) = io.of(INBOX_NS) else { return };
    if let Err(error) = ns.to(rooms).emit(kind, &event).await {
        tracing::warn!(%error, "inbox realtime publish failed");
    }
}

/// Tenant topic event input (Node `TenantEventInput`):
/// invalidation payload only, never full records/PII.
#[derive(Debug, Clone)]
pub struct TenantEventInput {
    /// Tenant id.
    pub tenant_id: String,
    /// One of TENANT_TOPICS.
    pub topic: String,
    /// Wire event name, e.g. `order.created`.
    pub kind: String,
    /// Invalidation data (ids/status), if any.
    pub data: Option<Value>,
}

/// Publish to the topic room only, as both the typed event and
/// `tenant.invalidate` (Node emitToRoom). Unknown topic or empty
/// tenant drops fail-closed. Never throws.
pub async fn publish_tenant_event(io: &SocketIo, input: TenantEventInput) {
    if input.tenant_id.is_empty() || !ticket::TENANT_TOPICS.contains(&input.topic.as_str()) {
        tracing::warn!(kind = %input.kind, topic = %input.topic, "dropping tenant realtime event (fail closed)");
        return;
    }
    let mut event = json!({
        "tenantId": input.tenant_id,
        "topic": input.topic,
        "type": input.kind,
        "id": uuid::Uuid::new_v4().to_string(),
        "at": iso8601_millis(now_ms()),
    });
    if let (Some(data), Some(obj)) = (input.data, event.as_object_mut()) {
        obj.insert("data".to_owned(), data);
    }
    let room = rooms::tenant_topic_room(&input.tenant_id, &input.topic);
    if let Some(ns) = io.of(TENANT_NS) {
        let _ = ns.to(room.clone()).emit(&input.kind, &event).await;
    }
    if let Some(ns) = io.of(TENANT_NS) {
        let _ = ns.to(room).emit("tenant.invalidate", &event).await;
    }
}

/// Emit `inbox.presence` counts for a conversation (best-effort).
pub async fn emit_presence(io: &SocketIo, state: &GatewayState, tenant: &str, conv: &str) {
    let (admins, visitors) = state.presence_counts(tenant, conv);
    publish_inbox_event(
        io,
        json!({
            "type": "inbox.presence",
            "tenantId": tenant,
            "conversationId": conv,
            "presence": { "admins": admins, "visitors": visitors },
        }),
    )
    .await;
}

/// Track conversation-room membership (presence counts).
pub fn track_join(state: &GatewayState, tenant: &str, conv: &str, sid: &str, actor: InboxActor) {
    state.track_join(tenant, conv, sid, actor);
}

/// Drop conversation-room membership.
pub fn track_leave(state: &GatewayState, tenant: &str, conv: &str, sid: &str) {
    state.track_leave(tenant, conv, sid);
}

/// Reauth timer for inbox sockets.
pub fn spawn_inbox_reauth(socket: SocketRef, after: Duration) {
    spawn_reauth_timer(socket, INBOX_NS, after);
}

#[cfg(test)]
#[allow(clippy::panic, clippy::expect_used, clippy::unwrap_used)]
mod tests {
    use super::*;

    #[test]
    fn origin_rule_matches_node() {
        assert!(same_host_origin(None, Some("x.bd")));
        assert!(same_host_origin(Some("https://x.bd"), None));
        assert!(same_host_origin(Some("https://X.bd:443"), Some("x.bd:443")));
        assert!(!same_host_origin(Some("https://evil.bd"), Some("x.bd")));
        assert!(!same_host_origin(Some("not a url"), Some("x.bd")));
        assert!(same_host_origin(
            Some("https://user@x.bd/path?q=1"),
            Some("x.bd")
        ));
    }

    #[test]
    fn send_window_cap() {
        let mut session = InboxSession::default();
        for i in 0..60 {
            assert!(session.allow_send(i));
        }
        assert!(!session.allow_send(59));
        assert!(session.allow_send(60_000));
    }
}
