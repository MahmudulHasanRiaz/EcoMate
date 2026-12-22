//! DB/service seams the inbox gateway calls into (Node:
//! `InboxService` + `InboxChannelsService`). The binary wires these
//! to the tenant DB; absent seams fail honestly in acks, never
//! fake success. Resume maps onto the messages-after-cursor read
//! (limit 100, `publicOnly` for visitors — internal notes excluded).

use std::future::Future;
use std::pin::Pin;
use std::sync::Arc;

use serde_json::Value;

/// Boxed async seam result.
pub type SeamFut<T> = Pin<Box<dyn Future<Output = T> + Send>>;

/// `message:send` input after gateway validation (Node parity).
#[derive(Debug, Clone)]
pub struct SendInput {
    /// Tenant from the verified ticket.
    pub tenant_id: String,
    /// `admin` or `visitor`.
    pub actor: String,
    /// Staff user id (admin).
    pub user_id: Option<String>,
    /// Target conversation (visitor: ticket-bound).
    pub conversation_id: String,
    /// Trimmed body text.
    pub body: String,
    /// `INTERNAL_NOTE` for kind=note, else `OUTBOUND` (admin).
    pub direction: String,
    /// Idempotent resend key, if supplied.
    pub client_message_id: Option<String>,
    /// Quoted message id, if supplied.
    pub reply_to_message_id: Option<String>,
    /// Attachment object, if supplied non-empty.
    pub attachment: Option<Value>,
    /// Catalog product ids (admin only).
    pub catalog_product_ids: Option<Vec<String>>,
}

/// `resume` input (Node `messagesAfter`).
#[derive(Debug, Clone)]
pub struct ResumeInput {
    /// Tenant from the verified ticket.
    pub tenant_id: String,
    /// Conversation scope, if any.
    pub conversation_id: Option<String>,
    /// Client cursor (last seen message), if any.
    pub cursor: Option<String>,
    /// Visitors only see public messages.
    pub public_only: bool,
    /// Page size (Node gateway passes 100).
    pub limit: u32,
}

/// `resume` output: realtimeMessage-shaped rows + next cursor.
#[derive(Debug, Clone)]
pub struct ResumeOutput {
    /// Messages oldest first.
    pub messages: Vec<Value>,
    /// Cursor for the next page, if more remain.
    pub next_cursor: Option<String>,
}

/// `read` input: tenant + actor leg + conversation.
#[derive(Debug, Clone)]
pub struct MarkReadInput {
    /// Tenant from the verified ticket.
    pub tenant_id: String,
    /// `admin` or `visitor`.
    pub actor: String,
    /// Conversation to mark read.
    pub conversation_id: String,
}

/// Async seam function type.
pub type SeamFn<Args, Out> = Arc<dyn Fn(Args) -> SeamFut<Out> + Send + Sync>;

/// Gateway service seams. All optional; absent = honest ack error.
#[derive(Clone, Default)]
pub struct InboxSeams {
    /// Assert conversation exists in tenant (join gate).
    pub assert_conversation: Option<SeamFn<(String, String), Result<(), String>>>,
    /// Staff display name for presence/viewer payloads.
    pub staff_name: Option<SeamFn<(String, String), String>>,
    /// Persist + dispatch a socket-sent message; returns the
    /// realtimeMessage wire shape. Err is the human-readable
    /// `describeSendError` text (gateway truncates to 300 chars).
    pub send: Option<SeamFn<SendInput, Result<Value, String>>>,
    /// Mark conversation read (visitor or admin leg by actor).
    pub mark_read: Option<SeamFn<MarkReadInput, Result<(), String>>>,
    /// Durable resume replay from DB.
    pub resume: Option<SeamFn<ResumeInput, Result<ResumeOutput, String>>>,
}
