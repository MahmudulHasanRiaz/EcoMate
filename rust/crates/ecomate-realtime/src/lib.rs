//! Socket.IO realtime gateway (PLAN section 7, Batch 3 spike).
//!
//! Mirrors the Node gateways' wire contract so admin/Flutter clients stay
//! unchanged: one Engine.IO endpoint at `/api/socket.io`, websocket-only,
//! namespaces `/tenant` and `/inbox`, ticket auth in the handshake `auth`
//! payload, same event names (inventory/websocket.csv).
//!
//! Spike scope: handshake auth placeholder, rooms, acks, presence/typing/
//! read/resume event handlers. Real ticket verification, tenant registry,
//! DB persistence and Redis adapter land in Batch 3 proper.

use std::time::Duration;

use serde_json::{Value, json};
use socketioxide::SocketIo;
use socketioxide::TransportType;
use socketioxide::extract::{AckSender, SocketRef, TryData};
use socketioxide::handler::ConnectHandler;
use socketioxide::layer::SocketIoLayer;

/// Crate name, for boot log / metrics labels.
pub const CRATE_NAME: &str = "ecomate-realtime";

/// Engine.IO path shared by both Node gateways.
pub const SOCKET_PATH: &str = "/api/socket.io";
/// Tenant namespace (tenant-events).
pub const TENANT_NS: &str = "/tenant";
/// Inbox namespace (Unified Inbox).
pub const INBOX_NS: &str = "/inbox";

/// Spike ticket value. Real 60s signed ticket verification replaces this.
const SPIKE_TICKET: &str = "spike-ticket";

/// Handshake auth middleware placeholder: Node verifies a signed ticket
/// from `handshake.auth.ticket` and rejects with `invalid_ticket`.
async fn ticket_middleware(TryData(auth): TryData<Value>) -> Result<(), &'static str> {
    let ok = auth
        .as_ref()
        .ok()
        .and_then(|v| v.get("ticket"))
        .and_then(Value::as_str)
        == Some(SPIKE_TICKET);
    if ok { Ok(()) } else { Err("invalid_ticket") }
}

/// Build the Socket.IO layer + handle, configured like the Node gateways:
/// websocket-only, 25s ping / 20s timeout, 64KiB max payload (inbox cap;
/// tenant's 16KiB cap is per-namespace in Node — one server here, noted
/// as a Batch 3 parity item).
pub fn socket_layer() -> (SocketIoLayer, SocketIo) {
    let (layer, io) = SocketIo::builder()
        .req_path(SOCKET_PATH)
        .transports([TransportType::Websocket])
        .ping_interval(Duration::from_secs(25))
        .ping_timeout(Duration::from_secs(20))
        .max_payload(64 * 1024)
        .build_layer();

    io.ns(
        TENANT_NS,
        (async |s: SocketRef| {
            // Node joins tenant + topic rooms derived from the ticket.
            s.join("tenant:spike");
            let _ = s.emit("tenant.ready", &json!({ "topics": [], "recovered": false }));
            // Spike-only broadcast probe (Node tenant ns has no client
            // handlers); proves room fanout + ack.
            s.on(
                "spike:broadcast",
                async |s: SocketRef, TryData(data): TryData<Value>, ack: AckSender| {
                    let payload = data.unwrap_or(Value::Null);
                    let _ = s
                        .to("tenant:spike")
                        .emit("tenant.invalidate", &payload)
                        .await;
                    let _ = ack.send(&json!({ "ok": true }));
                },
            );
        })
        .with(ticket_middleware),
    );

    io.ns(
        INBOX_NS,
        (async |s: SocketRef| {
            let _ = s.emit("inbox.ready", &json!({ "recovered": false }));

            s.on(
                "conversation:join",
                async |s: SocketRef, TryData(data): TryData<Value>, ack: AckSender| {
                    let conv = data
                        .as_ref()
                        .ok()
                        .and_then(|v| v.get("conversationId"))
                        .and_then(Value::as_str)
                        .unwrap_or("unknown")
                        .to_owned();
                    // Node room pattern: `${tenantId}:${conversationId}`.
                    s.join(format!("spike:{conv}"));
                    let _ = ack.send(&json!({ "ok": true, "conversationId": conv }));
                },
            );
            s.on(
                "conversation:leave",
                async |s: SocketRef, TryData(data): TryData<Value>, ack: AckSender| {
                    let conv = data
                        .as_ref()
                        .ok()
                        .and_then(|v| v.get("conversationId"))
                        .and_then(Value::as_str)
                        .unwrap_or("unknown")
                        .to_owned();
                    s.leave(format!("spike:{conv}"));
                    let _ = ack.send(&json!({ "ok": true }));
                },
            );
            s.on("presence:heartbeat", async |ack: AckSender| {
                let _ = ack.send(&json!({ "ok": true }));
            });
            s.on("presence:request", async |s: SocketRef, ack: AckSender| {
                let _ = s.emit("inbox.viewer-request", &json!({}));
                let _ = ack.send(&json!({ "ok": true }));
            });
            s.on(
                "message:send",
                async |s: SocketRef, TryData(data): TryData<Value>, ack: AckSender| {
                    let payload = data.unwrap_or(Value::Null);
                    let conv = payload
                        .get("conversationId")
                        .and_then(Value::as_str)
                        .unwrap_or("unknown")
                        .to_owned();
                    let _ = s
                        .to(format!("spike:{conv}"))
                        .emit("message", &payload)
                        .await;
                    let _ = ack.send(&json!({ "ok": true }));
                },
            );
            s.on(
                "typing",
                async |s: SocketRef, TryData(data): TryData<Value>| {
                    let payload = data.unwrap_or(Value::Null);
                    let conv = payload
                        .get("conversationId")
                        .and_then(Value::as_str)
                        .unwrap_or("unknown")
                        .to_owned();
                    let _ = s
                        .to(format!("spike:{conv}"))
                        .emit("inbox.typing", &payload)
                        .await;
                },
            );
            s.on("read", async |ack: AckSender| {
                let _ = ack.send(&json!({ "ok": true }));
            });
            s.on("resume", async |ack: AckSender| {
                // Node replays missed events from DB; spike acks only.
                let _ = ack.send(&json!({ "ok": true, "replayed": 0 }));
            });
        })
        .with(ticket_middleware),
    );

    (layer, io)
}

#[cfg(test)]
#[allow(clippy::panic, clippy::expect_used, clippy::unwrap_used)]
mod tests {
    use super::*;

    #[test]
    fn contract_constants_match_node() {
        assert_eq!(SOCKET_PATH, "/api/socket.io");
        assert_eq!(TENANT_NS, "/tenant");
        assert_eq!(INBOX_NS, "/inbox");
    }

    #[test]
    fn layer_builds_with_both_namespaces() {
        let (_layer, io) = socket_layer();
        let mut paths: Vec<String> = io.nsps().iter().map(|n| n.ns_path().to_owned()).collect();
        paths.sort();
        assert_eq!(paths, vec!["/inbox".to_owned(), "/tenant".to_owned()]);
    }
}
