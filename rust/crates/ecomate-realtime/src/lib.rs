//! Socket.IO realtime gateway (PLAN section 7, wave 4 production
//! wiring; socketioxide spike GO in REALTIME-SPIKE.md).
//!
//! Mirrors the Node gateways' wire contract so admin/Flutter/
//! storefront clients stay unchanged: one Engine.IO endpoint at
//! `/api/socket.io`, websocket-only, namespaces `/tenant` and
//! `/inbox`, 60s signed ticket in handshake `auth`, same-host
//! origin check, Node room names, 15-minute force-disconnect with
//! `{ns}.reauth`, viewer presence locks, typing throttle, send
//! rate limit and durable resume via DB seam.
//!
//! Known parity gaps (named, not hidden): no
//! connectionStateRecovery in socketioxide (`recovered` always
//! false; resume+DB replay and refetch-on-reconnect cover it, as
//! Node designed); one 64KiB payload cap for both namespaces
//! (Node tenant ns is 16KiB — tenant ns has no client handlers, so
//! nothing legitimate approaches it); Redis adapter protocol is
//! incompatible with JS `@socketio/redis-adapter`, so gateway
//! cutover is atomic across replicas (spike report).

mod gateway;
mod inbox_handlers;
mod inbox_ops;
mod presence;
mod rooms;
mod seams;
mod ticket;
mod timefmt;

use std::time::Duration;

use socketioxide::SocketIo;
use socketioxide::TransportType;
use socketioxide::layer::SocketIoLayer;

pub use gateway::{TenantEventInput, publish_inbox_event, publish_tenant_event};
pub use presence::{ConversationViewer, VIEWER_LOCK_TTL_MS, ViewerLocks};
pub use rooms::{
    inbox_admin_room, inbox_conversation_room, inbox_event_rooms, tenant_room, tenant_topic_room,
};
pub use seams::{InboxSeams, MarkReadInput, ResumeInput, ResumeOutput, SendInput};
pub use ticket::{
    InboxActor, InboxTicket, TENANT_TOPICS, TICKET_TTL_MS, TenantTicket, secret_from_env,
    sign_payload, topics_for_staff, verify_inbox_ticket, verify_payload, verify_tenant_ticket,
};

/// Crate name, for boot log / metrics labels.
pub const CRATE_NAME: &str = "ecomate-realtime";

/// Engine.IO path shared by both Node gateways.
pub const SOCKET_PATH: &str = "/api/socket.io";
/// Tenant namespace (tenant-events).
pub const TENANT_NS: &str = "/tenant";
/// Inbox namespace (Unified Inbox).
pub const INBOX_NS: &str = "/inbox";
/// Node force-disconnect age for both namespaces.
pub const MAX_SOCKET_SESSION: Duration = Duration::from_secs(15 * 60);

/// Gateway configuration.
#[derive(Debug, Clone)]
pub struct RealtimeConfig {
    /// Ticket signing secret; None rejects every handshake.
    pub secret: Option<String>,
    /// Force-disconnect age (Node 15min; proof servers shorten it).
    pub max_session: Duration,
}

impl RealtimeConfig {
    /// Node env parity: secret chain from [`secret_from_env`].
    pub fn from_env() -> Self {
        Self {
            secret: secret_from_env(),
            max_session: MAX_SOCKET_SESSION,
        }
    }
}

/// Build the Socket.IO layer + handle with explicit config/seams:
/// websocket-only, 25s ping / 20s timeout, 64KiB max payload.
pub fn socket_layer_with(config: RealtimeConfig, seams: InboxSeams) -> (SocketIoLayer, SocketIo) {
    let (layer, io) = SocketIo::builder()
        .req_path(SOCKET_PATH)
        .transports([TransportType::Websocket])
        .ping_interval(Duration::from_secs(25))
        .ping_timeout(Duration::from_secs(20))
        .max_payload(64 * 1024)
        .build_layer();
    gateway::register_namespaces(&io, &config, seams);
    (layer, io)
}

/// Production default: env secret chain, no DB seams wired yet
/// (inbox DB handlers ack honest errors until the binary passes
/// seams via [`socket_layer_with`]).
pub fn socket_layer() -> (SocketIoLayer, SocketIo) {
    socket_layer_with(RealtimeConfig::from_env(), InboxSeams::default())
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
        assert_eq!(MAX_SOCKET_SESSION, Duration::from_secs(900));
    }

    #[tokio::test]
    async fn layer_builds_with_both_namespaces() {
        let config = RealtimeConfig {
            secret: Some("test".to_owned()),
            max_session: MAX_SOCKET_SESSION,
        };
        let (_layer, io) = socket_layer_with(config, InboxSeams::default());
        let mut paths: Vec<String> = io.nsps().iter().map(|n| n.ns_path().to_owned()).collect();
        paths.sort();
        assert_eq!(paths, vec!["/inbox".to_owned(), "/tenant".to_owned()]);
    }
}
