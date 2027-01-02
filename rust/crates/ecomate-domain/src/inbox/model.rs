//! Inbox value types. String forms are the exact Node/DB values
//! (`dto/inbox.dto.ts`, `inbox.service.ts`, main `69d487c`).

use super::errors::InboxRuleError;

/// Unified Inbox V1 channels — exactly these five, no email.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Channel {
    /// Facebook Messenger.
    Messenger,
    /// Instagram DM.
    Instagram,
    /// WhatsApp Business.
    WhatsApp,
    /// TikTok DM.
    TikTok,
    /// Storefront website live chat (DB-delivered).
    Website,
}

impl Channel {
    /// All channels in Node `INBOX_CHANNELS` order.
    pub const ALL: [Channel; 5] = [
        Channel::Messenger,
        Channel::Instagram,
        Channel::WhatsApp,
        Channel::TikTok,
        Channel::Website,
    ];

    /// DB/wire value.
    pub fn as_str(self) -> &'static str {
        match self {
            Channel::Messenger => "MESSENGER",
            Channel::Instagram => "INSTAGRAM",
            Channel::WhatsApp => "WHATSAPP",
            Channel::TikTok => "TIKTOK",
            Channel::Website => "WEBSITE",
        }
    }

    /// Node `assertChannel`: case-insensitive, exact error message.
    pub fn parse(value: &str) -> Result<Channel, InboxRuleError> {
        let upper = value.to_uppercase();
        Channel::ALL
            .into_iter()
            .find(|c| c.as_str() == upper)
            .ok_or_else(|| {
                InboxRuleError::bad_request(
                    "channel must be one of MESSENGER, INSTAGRAM, WHATSAPP, TIKTOK, WEBSITE",
                )
            })
    }

    /// Sales Channels messaging-entity platform (DTO map); website none.
    pub fn entity_platform(self) -> Option<&'static str> {
        match self {
            Channel::Messenger => Some("facebook"),
            Channel::Instagram => Some("instagram"),
            Channel::WhatsApp => Some("whatsapp"),
            Channel::TikTok => Some("tiktok"),
            Channel::Website => None,
        }
    }

    /// Reverse of [`Channel::entity_platform`] (list filter derivation).
    pub fn from_entity_platform(platform: &str) -> Option<Channel> {
        Channel::ALL
            .into_iter()
            .find(|c| c.entity_platform() == Some(platform))
    }
}

/// Conversation work-queue status.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ConversationStatus {
    /// Needs staff attention.
    Open,
    /// Waiting (customer/provider).
    Pending,
    /// Done; `resolvedAt` stamped.
    Resolved,
}

impl ConversationStatus {
    /// DB/wire value.
    pub fn as_str(self) -> &'static str {
        match self {
            ConversationStatus::Open => "OPEN",
            ConversationStatus::Pending => "PENDING",
            ConversationStatus::Resolved => "RESOLVED",
        }
    }

    /// Parse the list-filter value; Node rejects anything else.
    pub fn parse_filter(value: &str) -> Result<ConversationStatus, InboxRuleError> {
        match value {
            "OPEN" => Ok(ConversationStatus::Open),
            "PENDING" => Ok(ConversationStatus::Pending),
            "RESOLVED" => Ok(ConversationStatus::Resolved),
            _ => Err(InboxRuleError::bad_request(
                "status must be one of OPEN, PENDING, RESOLVED",
            )),
        }
    }
}

/// Channel connection state; a channel is CONNECTED only when a real
/// connection row says so (Node honesty rule).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ConnectionStatus {
    /// No connection row exists.
    NotConfigured,
    /// Real connected account.
    Connected,
    /// Was connected, now disconnected.
    Disconnected,
    /// Connection in error state.
    Error,
}

impl ConnectionStatus {
    /// DB/wire value.
    pub fn as_str(self) -> &'static str {
        match self {
            ConnectionStatus::NotConfigured => "NOT_CONFIGURED",
            ConnectionStatus::Connected => "CONNECTED",
            ConnectionStatus::Disconnected => "DISCONNECTED",
            ConnectionStatus::Error => "ERROR",
        }
    }
}

/// Message direction. Internal notes never leave the building.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Direction {
    /// Customer -> staff.
    Inbound,
    /// Staff -> customer (provider or website DB delivery).
    Outbound,
    /// Staff-only note, text only.
    InternalNote,
}

impl Direction {
    /// DB/wire value.
    pub fn as_str(self) -> &'static str {
        match self {
            Direction::Inbound => "INBOUND",
            Direction::Outbound => "OUTBOUND",
            Direction::InternalNote => "INTERNAL_NOTE",
        }
    }

    /// Parse a stored value; unknown stays `None` (never guessed).
    pub fn parse(value: &str) -> Option<Direction> {
        match value {
            "INBOUND" => Some(Direction::Inbound),
            "OUTBOUND" => Some(Direction::Outbound),
            "INTERNAL_NOTE" => Some(Direction::InternalNote),
            _ => None,
        }
    }
}

/// Who produced a message (P0 audit taxonomy). Human FRT/ART
/// count `HumanAgent` only; bot/ai/auto-reply are measured
/// separately and never clear the human waiting queue.
/// Historical rows backfill human/customer (Boss decision);
/// `Unknown` is only for new rows without actor evidence.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ActorKind {
    Customer,
    HumanAgent,
    Bot,
    Ai,
    SystemAutoReply,
    System,
    Unknown,
}

impl ActorKind {
    pub fn as_str(self) -> &'static str {
        match self {
            ActorKind::Customer => "customer",
            ActorKind::HumanAgent => "human_agent",
            ActorKind::Bot => "bot",
            ActorKind::Ai => "ai",
            ActorKind::SystemAutoReply => "system_auto_reply",
            ActorKind::System => "system",
            ActorKind::Unknown => "unknown",
        }
    }

    pub fn parse(value: &str) -> Option<ActorKind> {
        match value {
            "customer" => Some(ActorKind::Customer),
            "human_agent" => Some(ActorKind::HumanAgent),
            "bot" => Some(ActorKind::Bot),
            "ai" => Some(ActorKind::Ai),
            "system_auto_reply" => Some(ActorKind::SystemAutoReply),
            "system" => Some(ActorKind::System),
            "unknown" => Some(ActorKind::Unknown),
            _ => None,
        }
    }

    /// Meta echo classification (pre-AI gate): an echo carrying
    /// `app_id` was sent through an app — bot, third-party CRM,
    /// or our own automation — so it is never stamped
    /// human_agent and never clears the human waiting queue /
    /// anchors Human FRT. Only an app-less echo (human typing in
    /// Meta Business Suite / Page inbox) is a human reply,
    /// unattributed. Staff sends from EcoMate claim their own
    /// row on echo-merge, keeping the staff sender + human stamp.
    pub fn derive_echo(app_id: Option<&str>) -> ActorKind {
        match app_id {
            Some(id) if !id.trim().is_empty() => ActorKind::Bot,
            _ => ActorKind::HumanAgent,
        }
    }

    /// Derive from insert-site evidence. Echo uses
    /// `derive_echo` appId rules; auto-reply metadata is system
    /// evidence; sender-less outbound stays Unknown.
    pub fn derive(
        direction: Direction,
        has_sender: bool,
        echo: bool,
        auto_reply: bool,
    ) -> ActorKind {
        match direction {
            Direction::Inbound => ActorKind::Customer,
            Direction::InternalNote => {
                if has_sender {
                    ActorKind::HumanAgent
                } else {
                    ActorKind::System
                }
            }
            Direction::Outbound if auto_reply => ActorKind::SystemAutoReply,
            Direction::Outbound if has_sender => ActorKind::HumanAgent,
            Direction::Outbound if echo => ActorKind::derive_echo(None),
            Direction::Outbound => ActorKind::Unknown,
        }
    }
}

/// Message delivery status (send state machine, see rules).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum MessageStatus {
    /// Internal note recorded (terminal).
    Recorded,
    /// Stored, waiting for the provider send worker.
    Queued,
    /// Handed to provider / website DB-delivered.
    Sent,
    /// Provider confirmed delivery (webhook).
    Delivered,
    /// Customer read it (webhook/read receipt).
    Read,
    /// Send failed terminally; `lastError` carries the reason.
    Failed,
}

impl MessageStatus {
    /// DB/wire value.
    pub fn as_str(self) -> &'static str {
        match self {
            MessageStatus::Recorded => "RECORDED",
            MessageStatus::Queued => "QUEUED",
            MessageStatus::Sent => "SENT",
            MessageStatus::Delivered => "DELIVERED",
            MessageStatus::Read => "READ",
            MessageStatus::Failed => "FAILED",
        }
    }

    /// Parse a stored value; unknown stays `None`.
    pub fn parse(value: &str) -> Option<MessageStatus> {
        match value {
            "RECORDED" => Some(MessageStatus::Recorded),
            "QUEUED" => Some(MessageStatus::Queued),
            "SENT" => Some(MessageStatus::Sent),
            "DELIVERED" => Some(MessageStatus::Delivered),
            "READ" => Some(MessageStatus::Read),
            "FAILED" => Some(MessageStatus::Failed),
            _ => None,
        }
    }
}

/// Response-time insight for one conversation (Node
/// `responseTimeStats` shape, shared with the list SQL aggregate).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ResponseTimeStats {
    /// Completed customer->staff segments measured.
    pub count: usize,
    /// Mean latency, rounded to ms.
    pub average_ms: i64,
    /// Fastest segment ms.
    pub fastest_ms: i64,
    /// Slowest segment ms.
    pub slowest_ms: i64,
    /// First completed segment ms (customer's first reply wait).
    pub first_ms: i64,
    /// Current unanswered wait ms, if any.
    pub pending_ms: Option<i64>,
}

/// Conversation viewer presence lock (Node `VIEWER_LOCK_TTL_MS`).
pub const VIEWER_LOCK_TTL_MS: i64 = 45_000;

/// Auto-reply per-conversation cooldown (Node `maybeAutoReply`).
pub const AUTO_REPLY_COOLDOWN_MS: i64 = 60_000;

/// Thread page size in conversation detail (Node `THREAD_MESSAGE_LIMIT`).
pub const THREAD_MESSAGE_LIMIT: i64 = 200;
