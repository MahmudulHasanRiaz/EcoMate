//! Pure inbox rules ported from Node main `69d487c`:
//! `inbox.service.ts` guards, `inbox-message-content.ts`,
//! `chat-media.ts` caps, `inbox-events.service.ts` (rooms, viewer
//! lock, response-time). No IO; timestamps are epoch ms inputs.

use serde_json::Value;

use super::errors::InboxRuleError;
use super::model::{Channel, Direction, MessageStatus};
use super::rules_content::{parse_attachment, parse_quick_replies, parse_template};

type RuleResult<T> = Result<T, InboxRuleError>;

pub(super) fn bad(message: impl Into<String>) -> InboxRuleError {
    InboxRuleError::bad_request(message)
}

/// JS `String.length` counts UTF-16 code units; Node length caps
/// (body 10000 etc.) use it, so parity counts the same way.
pub fn js_len(s: &str) -> usize {
    s.encode_utf16().count()
}

/// JS `slice(0, n)` on UTF-16 units; a split surrogate becomes the
/// replacement char here (Node keeps a lone surrogate — divergence
/// only for astral chars exactly at the cap, noted in coverage doc).
pub fn js_slice(s: &str, n: usize) -> String {
    if js_len(s) <= n {
        return s.to_string();
    }
    let units: Vec<u16> = s.encode_utf16().take(n).collect();
    String::from_utf16_lossy(&units)
}

// ── Send state machine + postMessage guards ─────────────────────────

/// Legal delivery transitions. Webhook statuses may skip DELIVERED
/// (SENT -> READ); READ/FAILED/RECORDED are terminal. A repeated
/// same-status webhook is a no-op, not an error (idempotent ingest).
pub fn can_transition(from: MessageStatus, to: MessageStatus) -> bool {
    use MessageStatus::*;
    if from == to {
        return true;
    }
    matches!(
        (from, to),
        (Queued, Sent)
            // Delivery/read webhook racing the settle, matched
            // by external id: provider acceptance is proven.
            | (Queued, Delivered)
            | (Queued, Read)
            | (Queued, Failed)
            | (Sent, Delivered)
            | (Sent, Read)
            | (Sent, Failed)
            | (Delivered, Read)
            | (Delivered, Failed)
    )
}

/// Exact staff-facing reason a reply cannot leave on a disconnected
/// account (Node `disconnectedReplyMessage`).
pub fn disconnected_reply_message(channel: Channel) -> &'static str {
    if channel == Channel::Messenger {
        "This Page is disconnected. Reconnect the Page to continue this conversation."
    } else {
        "This account is disconnected. Reconnect the account to continue this conversation."
    }
}

/// Meta messaging window for one conversation, from the customer's
/// last inbound action (Meta policy, checked 2026-12-30):
/// Messenger/Instagram standard window 24h, then a MANUAL human
/// reply may use the HUMAN_AGENT message tag up to 7 days (tag
/// needs App Review approval; never automated/promotional).
/// WhatsApp customer-service window 24h, then approved template
/// only. Website/TikTok have no Meta window here (`none`).
/// `last_inbound_ms: None` = customer never wrote: no window was
/// opened, so Meta channels report `closed`/`template_only`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum MessagingWindow {
    Open,
    HumanAgent,
    Closed,
    TemplateOnly,
    None,
}

impl MessagingWindow {
    pub fn as_str(self) -> &'static str {
        match self {
            MessagingWindow::Open => "open",
            MessagingWindow::HumanAgent => "human_agent",
            MessagingWindow::Closed => "closed",
            MessagingWindow::TemplateOnly => "template_only",
            MessagingWindow::None => "none",
        }
    }
}

pub fn messaging_window(
    channel: Channel,
    last_inbound_ms: Option<i64>,
    now_ms: i64,
) -> MessagingWindow {
    const HOUR_MS: i64 = 3_600_000;
    let age = last_inbound_ms.map(|at| now_ms.saturating_sub(at));
    match channel {
        Channel::Messenger | Channel::Instagram => match age {
            Some(age) if age < 24 * HOUR_MS => MessagingWindow::Open,
            Some(age) if age < 7 * 24 * HOUR_MS => MessagingWindow::HumanAgent,
            _ => MessagingWindow::Closed,
        },
        Channel::WhatsApp => match age {
            Some(age) if age < 24 * HOUR_MS => MessagingWindow::Open,
            _ => MessagingWindow::TemplateOnly,
        },
        _ => MessagingWindow::None,
    }
}

/// Validated postMessage content legs (Node order: attachment,
/// quickReplies, template parse before the empty check).
#[derive(Debug, Clone, PartialEq)]
pub struct PostContent {
    /// Trimmed body (may be empty with attachment/catalog/template).
    pub body: String,
    /// Normalised attachment.
    pub attachment: Option<Value>,
    /// Normalised quick replies.
    pub quick_replies: Option<Vec<String>>,
    /// Normalised WhatsApp template.
    pub template: Option<Value>,
}

/// Node `postMessage` content guards (catalog presence is resolved
/// by the caller against the DB before this, as in Node).
pub fn validate_post_content(
    direction: Direction,
    body: Option<&str>,
    attachment: Option<&Value>,
    quick_replies: Option<&Value>,
    template: Option<&Value>,
    has_catalog: bool,
) -> RuleResult<PostContent> {
    let body = body.unwrap_or("").trim().to_string();
    let attachment = parse_attachment(attachment)?;
    let quick = parse_quick_replies(quick_replies)?;
    let template = parse_template(template)?;
    if body.is_empty() && attachment.is_none() && !has_catalog && template.is_none() {
        return Err(bad("body, attachment, catalog or template is required"));
    }
    if js_len(&body) > 10000 {
        return Err(bad("body must be at most 10000 characters"));
    }
    if direction == Direction::InternalNote
        && (attachment.is_some() || has_catalog || quick.is_some() || template.is_some())
    {
        return Err(bad("Internal notes are text only"));
    }
    Ok(PostContent {
        body,
        attachment,
        quick_replies: quick,
        template,
    })
}

/// Initial status for a staff message, or the exact Node conflict.
/// `connection_connected` is false when no connection row exists;
/// `website_enabled` is the storefront-chat toggle for WEBSITE.
pub fn initial_message_status(
    direction: Direction,
    channel: Channel,
    connection_connected: bool,
    website_enabled: bool,
    has_template: bool,
) -> RuleResult<MessageStatus> {
    if has_template && channel != Channel::WhatsApp {
        return Err(bad(format!(
            "Template messages are WhatsApp-only; this conversation is {}. Send a normal message instead.",
            channel.as_str()
        )));
    }
    if direction == Direction::InternalNote {
        return Ok(MessageStatus::Recorded);
    }
    let blocked = if channel == Channel::Website {
        !connection_connected || !website_enabled
    } else {
        !connection_connected
    };
    if blocked {
        return Err(InboxRuleError::conflict(if channel == Channel::Website {
            "Website live chat requires Unified Inbox + EcoMate Website and must be turned on; the reply was not sent."
                .to_string()
        } else {
            disconnected_reply_message(channel).to_string()
        }));
    }
    // Website delivers through the DB (SENT); external queues (QUEUED).
    Ok(if channel == Channel::Website {
        MessageStatus::Sent
    } else {
        MessageStatus::Queued
    })
}

// ── Edit / delete / react guards ────────────────────────────────────

/// Node `editMessage` guards, in Node order.
pub fn validate_edit(
    channel: Channel,
    direction: Direction,
    sender_user_id: Option<&str>,
    user_id: Option<&str>,
    deleted: bool,
    body: &str,
) -> RuleResult<String> {
    let body = body.trim();
    if body.is_empty() {
        return Err(bad("body must not be empty"));
    }
    if js_len(body) > 10000 {
        return Err(bad("body must be at most 10000 characters"));
    }
    if channel != Channel::Website {
        return Err(bad(format!(
            "Editing messages is not supported on {}; only website live chat messages can be edited. Send a follow-up message instead.",
            channel.as_str()
        )));
    }
    if direction == Direction::Inbound {
        return Err(bad("Customer messages cannot be edited"));
    }
    if user_id.is_none() || sender_user_id != user_id {
        return Err(InboxRuleError::forbidden(
            "Only the author can edit this message",
        ));
    }
    if deleted {
        return Err(bad("Deleted messages cannot be edited"));
    }
    Ok(body.to_string())
}

/// Node `deleteMessage` guards, in Node order.
pub fn validate_delete(
    channel: Channel,
    direction: Direction,
    sender_user_id: Option<&str>,
    user_id: Option<&str>,
    deleted: bool,
) -> RuleResult<()> {
    if channel != Channel::Website {
        return Err(bad(format!(
            "Deleting messages is not supported on {}; only website live chat messages can be deleted.",
            channel.as_str()
        )));
    }
    if direction == Direction::Inbound {
        return Err(bad("Customer messages cannot be deleted"));
    }
    if user_id.is_none() || sender_user_id != user_id {
        return Err(InboxRuleError::forbidden(
            "Only the author can delete this message",
        ));
    }
    if deleted {
        return Err(bad("Message is already deleted"));
    }
    Ok(())
}

/// Node `reactToMessage` input guards; returns the trimmed emoji
/// (empty = remove the staff member's reaction).
pub fn validate_reaction(user_id: Option<&str>, emoji: &str, deleted: bool) -> RuleResult<String> {
    if user_id.is_none() {
        return Err(bad("Staff user is required to react"));
    }
    let emoji = emoji.trim();
    if !emoji.is_empty() && (js_len(emoji) > 32 || emoji.chars().any(char::is_whitespace)) {
        return Err(bad("emoji must be a single emoji"));
    }
    if deleted {
        return Err(bad("Cannot react to a deleted message"));
    }
    Ok(emoji.to_string())
}
