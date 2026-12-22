//! `/inbox` namespace handlers, ack-for-ack Node parity
//! (`inbox-realtime.gateway.ts`, main `69d487c`): conversation
//! join/leave with viewer lock, presence heartbeat/request,
//! message:send (rate limit + validation), typing throttle, read,
//! durable resume via seam. Rooms derive only from the ticket.

use std::sync::{Arc, Mutex};

use serde_json::{Value, json};
use socketioxide::SocketIo;
use socketioxide::extract::{AckSender, SocketRef, TryData};

use crate::gateway::{
    GatewayState, InboxSession, broadcast_viewer, emit_presence, spawn_inbox_reauth, track_join,
    track_leave,
};
use crate::inbox_ops::{join_conversation, send_message};
use crate::rooms;
use crate::seams::{MarkReadInput, ResumeInput};
use crate::ticket::{InboxActor, InboxTicket};
use crate::timefmt::{iso8601_millis, now_ms};

fn body_record(data: &Result<Value, impl std::fmt::Debug>) -> Value {
    match data {
        Ok(value) if value.is_object() => value.clone(),
        _ => json!({}),
    }
}

pub fn body_string(body: &Value, key: &str) -> String {
    body.get(key)
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_owned()
}

pub async fn staff_name(state: &GatewayState, tenant: &str, user_id: &str) -> String {
    match &state.seams.staff_name {
        Some(f) => f((tenant.to_owned(), user_id.to_owned())).await,
        None => String::new(),
    }
}

/// Release viewer lock + broadcast null when it was held (Node
/// `releaseViewerLock`, admin only).
pub async fn release_viewer(
    io: &SocketIo,
    state: &GatewayState,
    ticket: &InboxTicket,
    conversation_id: &str,
) {
    if ticket.actor != InboxActor::Admin {
        return;
    }
    if state.viewers.release(
        &ticket.tenant_id,
        conversation_id,
        ticket.user_id.as_deref(),
    ) {
        broadcast_viewer(io, &ticket.tenant_id, conversation_id, None).await;
    }
}

/// Connection entry: join ticket rooms, ready event, handlers,
/// disconnect cleanup, 15-minute reauth timer.
pub async fn connect_inbox(
    socket: SocketRef,
    io: SocketIo,
    state: Arc<GatewayState>,
    ticket: InboxTicket,
) {
    let session = Arc::new(Mutex::new(InboxSession::default()));
    let sid = socket.id.to_string();

    match ticket.actor {
        InboxActor::Admin => socket.join(rooms::inbox_admin_room(&ticket.tenant_id)),
        InboxActor::Visitor => {
            if let Some(conv) = &ticket.conversation_id {
                if let Ok(mut s) = session.lock() {
                    s.joined_conversation_id = Some(conv.clone());
                }
                socket.join(rooms::inbox_conversation_room(&ticket.tenant_id, conv));
                track_join(&state, &ticket.tenant_id, conv, &sid, ticket.actor);
                emit_presence(&io, &state, &ticket.tenant_id, conv).await;
            }
        }
    }

    spawn_inbox_reauth(socket.clone(), state.max_session);
    let _ = socket.emit(
        "inbox.ready",
        &json!({
            "actor": ticket.actor.as_str(),
            "conversationId": ticket.conversation_id,
            "recovered": false,
            "serverTime": iso8601_millis(now_ms()),
        }),
    );

    register_handlers(&socket, &io, &state, &ticket, &session, &sid);

    // Disconnect: release viewer, presence update (Node).
    {
        let io = io.clone();
        let state = Arc::clone(&state);
        let ticket = ticket.clone();
        let session = Arc::clone(&session);
        let sid = sid.clone();
        socket.on_disconnect(move |_socket: SocketRef| {
            let io = io.clone();
            let state = Arc::clone(&state);
            let ticket = ticket.clone();
            let session = Arc::clone(&session);
            let sid = sid.clone();
            async move {
                let joined = session
                    .lock()
                    .ok()
                    .and_then(|s| s.joined_conversation_id.clone());
                if let Some(conv) = joined {
                    release_viewer(&io, &state, &ticket, &conv).await;
                    track_leave(&state, &ticket.tenant_id, &conv, &sid);
                    emit_presence(&io, &state, &ticket.tenant_id, &conv).await;
                }
            }
        });
    }
}

fn register_handlers(
    socket: &SocketRef,
    io: &SocketIo,
    state: &Arc<GatewayState>,
    ticket: &InboxTicket,
    session: &Arc<Mutex<InboxSession>>,
    sid: &str,
) {
    // conversation:join (admin, viewer lock, force for managers)
    {
        let io = io.clone();
        let state = Arc::clone(state);
        let ticket = ticket.clone();
        let session = Arc::clone(session);
        let sid = sid.to_owned();
        socket.on(
            "conversation:join",
            move |socket: SocketRef, TryData(data): TryData<Value>, ack: AckSender| {
                let io = io.clone();
                let state = Arc::clone(&state);
                let ticket = ticket.clone();
                let session = Arc::clone(&session);
                let sid = sid.clone();
                async move {
                    let reply = join_conversation(
                        &socket,
                        &io,
                        &state,
                        &ticket,
                        &session,
                        &sid,
                        &body_record(&data),
                    )
                    .await;
                    let _ = ack.send(&reply);
                }
            },
        );
    }

    // conversation:leave
    {
        let io = io.clone();
        let state = Arc::clone(state);
        let ticket = ticket.clone();
        let session = Arc::clone(session);
        let sid = sid.to_owned();
        socket.on(
            "conversation:leave",
            move |socket: SocketRef, ack: AckSender| {
                let io = io.clone();
                let state = Arc::clone(&state);
                let ticket = ticket.clone();
                let session = Arc::clone(&session);
                let sid = sid.clone();
                async move {
                    let joined = session
                        .lock()
                        .ok()
                        .and_then(|mut s| s.joined_conversation_id.take());
                    if let Some(conv) = joined {
                        release_viewer(&io, &state, &ticket, &conv).await;
                        socket.leave(rooms::inbox_conversation_room(&ticket.tenant_id, &conv));
                        track_leave(&state, &ticket.tenant_id, &conv, &sid);
                        emit_presence(&io, &state, &ticket.tenant_id, &conv).await;
                    }
                    let _ = ack.send(&json!({ "ok": true }));
                }
            },
        );
    }

    // presence:heartbeat
    {
        let state = Arc::clone(state);
        let ticket = ticket.clone();
        let session = Arc::clone(session);
        socket.on("presence:heartbeat", move |ack: AckSender| {
            let joined = session
                .lock()
                .ok()
                .and_then(|s| s.joined_conversation_id.clone());
            let ok = ticket.actor == InboxActor::Admin
                && joined.is_some_and(|conv| {
                    state.viewers.heartbeat(
                        &ticket.tenant_id,
                        &conv,
                        ticket.user_id.as_deref().unwrap_or_default(),
                        now_ms(),
                    )
                });
            async move {
                let _ = ack.send(&json!({ "ok": ok }));
            }
        });
    }

    // presence:request
    {
        let io = io.clone();
        let state = Arc::clone(state);
        let ticket = ticket.clone();
        socket.on(
            "presence:request",
            move |TryData(data): TryData<Value>, ack: AckSender| {
                let io = io.clone();
                let state = Arc::clone(&state);
                let ticket = ticket.clone();
                async move {
                    let body = body_record(&data);
                    let conv = body_string(&body, "conversationId");
                    if ticket.actor != InboxActor::Admin || conv.is_empty() {
                        let _ = ack.send(&json!({ "ok": false }));
                        return;
                    }
                    let name = staff_name(
                        &state,
                        &ticket.tenant_id,
                        ticket.user_id.as_deref().unwrap_or_default(),
                    )
                    .await;
                    if let Some(ns) = io.of(crate::INBOX_NS) {
                        let payload = json!({
                            "id": now_ms().to_string(),
                            "type": "inbox.viewer-request",
                            "tenantId": ticket.tenant_id,
                            "conversationId": conv,
                            "from": { "userId": ticket.user_id, "name": name },
                            "at": iso8601_millis(now_ms()),
                        });
                        let _ = ns
                            .to(rooms::inbox_conversation_room(&ticket.tenant_id, &conv))
                            .emit("inbox.viewer-request", &payload)
                            .await;
                    }
                    let _ = ack.send(&json!({ "ok": true }));
                }
            },
        );
    }

    // message:send
    {
        let state = Arc::clone(state);
        let ticket = ticket.clone();
        let session = Arc::clone(session);
        socket.on(
            "message:send",
            move |TryData(data): TryData<Value>, ack: AckSender| {
                let state = Arc::clone(&state);
                let ticket = ticket.clone();
                let session = Arc::clone(&session);
                async move {
                    let reply = send_message(&state, &ticket, &session, &body_record(&data)).await;
                    let _ = ack.send(&reply);
                }
            },
        );
    }

    // typing (1200ms throttle, excludes sender)
    {
        let ticket = ticket.clone();
        let session = Arc::clone(session);
        socket.on(
            "typing",
            move |socket: SocketRef, TryData(data): TryData<Value>, ack: AckSender| {
                let ticket = ticket.clone();
                let session = Arc::clone(&session);
                async move {
                    let body = body_record(&data);
                    let now = now_ms();
                    let joined = {
                        let Ok(mut s) = session.lock() else {
                            let _ = ack.send(&json!({ "ok": false }));
                            return;
                        };
                        let Some(conv) = s.joined_conversation_id.clone() else {
                            let _ = ack.send(&json!({ "ok": false }));
                            return;
                        };
                        if s.last_typing_at_ms.is_some_and(|t| now - t < 1_200) {
                            let _ = ack.send(&json!({ "ok": true }));
                            return;
                        }
                        s.last_typing_at_ms = Some(now);
                        conv
                    };
                    let payload = json!({
                        "id": format!("{}:{}", socket.id, now),
                        "type": "inbox.typing",
                        "tenantId": ticket.tenant_id,
                        "conversationId": joined,
                        "actor": ticket.actor.as_str(),
                        "typing": body.get("typing").and_then(Value::as_bool) != Some(false),
                        "at": iso8601_millis(now),
                    });
                    let _ = socket
                        .to(rooms::inbox_conversation_room(&ticket.tenant_id, &joined))
                        .emit("inbox.typing", &payload)
                        .await;
                    let _ = ack.send(&json!({ "ok": true }));
                }
            },
        );
    }

    // read
    {
        let state = Arc::clone(state);
        let ticket = ticket.clone();
        let session = Arc::clone(session);
        socket.on(
            "read",
            move |TryData(data): TryData<Value>, ack: AckSender| {
                let state = Arc::clone(&state);
                let ticket = ticket.clone();
                let session = Arc::clone(&session);
                async move {
                    let body = body_record(&data);
                    let joined = session
                        .lock()
                        .ok()
                        .and_then(|s| s.joined_conversation_id.clone());
                    let conv = if ticket.actor == InboxActor::Visitor {
                        ticket.conversation_id.clone()
                    } else {
                        let from_body = body_string(&body, "conversationId");
                        if from_body.is_empty() {
                            joined
                        } else {
                            Some(from_body)
                        }
                    };
                    let Some(conv) = conv.filter(|c| !c.is_empty()) else {
                        let _ = ack.send(&json!({ "ok": false, "error": "conversation_required" }));
                        return;
                    };
                    let result = match &state.seams.mark_read {
                        Some(f) => {
                            f(MarkReadInput {
                                tenant_id: ticket.tenant_id.clone(),
                                actor: ticket.actor.as_str().to_owned(),
                                conversation_id: conv,
                            })
                            .await
                        }
                        None => Err("read seam unavailable".to_owned()),
                    };
                    let reply = match result {
                        Ok(()) => json!({ "ok": true }),
                        Err(_) => json!({ "ok": false, "error": "read_failed" }),
                    };
                    let _ = ack.send(&reply);
                }
            },
        );
    }

    // resume (durable DB replay via seam)
    {
        let state = Arc::clone(state);
        let ticket = ticket.clone();
        let session = Arc::clone(session);
        socket.on(
            "resume",
            move |TryData(data): TryData<Value>, ack: AckSender| {
                let state = Arc::clone(&state);
                let ticket = ticket.clone();
                let session = Arc::clone(&session);
                async move {
                    let body = body_record(&data);
                    let joined = session
                        .lock()
                        .ok()
                        .and_then(|s| s.joined_conversation_id.clone());
                    let conv = if ticket.actor == InboxActor::Visitor {
                        ticket.conversation_id.clone()
                    } else {
                        let from_body = body_string(&body, "conversationId");
                        if from_body.is_empty() {
                            joined
                        } else {
                            Some(from_body)
                        }
                    };
                    let cursor = {
                        let c = body_string(&body, "cursor");
                        if c.is_empty() { None } else { Some(c) }
                    };
                    let input = ResumeInput {
                        tenant_id: ticket.tenant_id.clone(),
                        conversation_id: conv,
                        cursor,
                        public_only: ticket.actor == InboxActor::Visitor,
                        limit: 100,
                    };
                    let reply = match &state.seams.resume {
                        Some(f) => match f(input).await {
                            Ok(out) => json!({
                                "ok": true,
                                "messages": out.messages,
                                "nextCursor": out.next_cursor,
                            }),
                            Err(error) => {
                                tracing::warn!(%error, "inbox resume failed");
                                json!({ "ok": false, "messages": [], "nextCursor": null })
                            }
                        },
                        None => json!({ "ok": false, "messages": [], "nextCursor": null }),
                    };
                    let _ = ack.send(&reply);
                }
            },
        );
    }
}
