//! Request shapes mirroring Node `dto/inbox.dto.ts` (main `69d487c`).
//! Validation messages follow Nest class-validator wording; the
//! guard chain (feature/roles/permissions) runs in middleware.

use ecomate_domain::inbox::js_len;
use serde::Deserialize;
use serde_json::Value;

/// Authenticated staff actor, inserted by the session guard lane.
/// Absent = no signed-in user (Node `user?.userId` undefined paths).
#[derive(Debug, Clone, Default)]
pub struct InboxActor {
    /// Staff user id.
    pub user_id: Option<String>,
    /// Effective permission keys (socket ticket payload).
    pub permissions: Vec<String>,
}

fn check_len(errors: &mut Vec<String>, field: &str, value: Option<&str>, max: usize) {
    if let Some(v) = value
        && js_len(v) > max
    {
        errors.push(format!(
            "{field} must be shorter than or equal to {max} characters"
        ));
    }
}

fn check_required_string(errors: &mut Vec<String>, field: &str, value: Option<&str>, max: usize) {
    match value {
        None => errors.push(format!("{field} should not be empty")),
        Some(v) => check_len(errors, field, Some(v), max),
    }
}

/// PATCH /api/inbox/conversations/:id
#[derive(Debug, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct UpdateConversationDto {
    /// Null unassigns; omit leaves unchanged (presence tracked raw).
    #[serde(default, deserialize_with = "present_option")]
    pub assigned_to_user_id: Option<Option<String>>,
    /// OPEN/PENDING/RESOLVED.
    pub status: Option<String>,
    /// True clears unreadCount.
    pub mark_read: Option<bool>,
}

/// Deserialize distinguishing absent from explicit null.
pub(crate) fn present_option_pub<'de, D>(d: D) -> Result<Option<Option<String>>, D::Error>
where
    D: serde::Deserializer<'de>,
{
    present_option(d)
}

fn present_option<'de, D>(d: D) -> Result<Option<Option<String>>, D::Error>
where
    D: serde::Deserializer<'de>,
{
    Option::<String>::deserialize(d).map(Some)
}

impl UpdateConversationDto {
    /// class-validator parity messages.
    pub fn validate(&self) -> Vec<String> {
        let mut e = Vec::new();
        if let Some(Some(id)) = &self.assigned_to_user_id {
            check_len(&mut e, "assignedToUserId", Some(id), 100);
        }
        if let Some(s) = &self.status
            && !["OPEN", "PENDING", "RESOLVED"].contains(&s.as_str())
        {
            e.push("status must be one of the following values: OPEN, PENDING, RESOLVED".into());
        }
        e
    }
}

/// POST /api/inbox/conversations/:id/messages
#[derive(Debug, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct PostMessageDto {
    /// OUTBOUND or INTERNAL_NOTE (required).
    pub direction: Option<String>,
    /// Message text (<=10000).
    pub body: Option<String>,
    /// Client idempotency key.
    pub client_message_id: Option<String>,
    /// Reply-to message id in same conversation.
    pub reply_to_message_id: Option<String>,
    /// Media attachment object, validated in domain rules.
    pub attachment: Option<Value>,
    /// Product ids to snapshot as catalog cards (<=20).
    pub catalog_product_ids: Option<Vec<String>>,
    /// Quick-reply chips (<=13).
    pub quick_replies: Option<Value>,
    /// WhatsApp template object.
    pub template: Option<Value>,
}

impl PostMessageDto {
    /// class-validator parity messages.
    pub fn validate(&self) -> Vec<String> {
        let mut e = Vec::new();
        match self.direction.as_deref() {
            Some("OUTBOUND" | "INTERNAL_NOTE") => {}
            _ => e.push(
                "direction must be one of the following values: OUTBOUND, INTERNAL_NOTE".into(),
            ),
        }
        check_len(&mut e, "body", self.body.as_deref(), 10000);
        check_len(
            &mut e,
            "clientMessageId",
            self.client_message_id.as_deref(),
            100,
        );
        check_len(
            &mut e,
            "replyToMessageId",
            self.reply_to_message_id.as_deref(),
            100,
        );
        if let Some(ids) = &self.catalog_product_ids
            && ids.len() > 20
        {
            e.push("catalogProductIds must contain no more than 20 elements".into());
        }
        if let Some(q) = &self.quick_replies
            && q.as_array().is_some_and(|a| a.len() > 13)
        {
            e.push("quickReplies must contain no more than 13 elements".into());
        }
        e
    }
}

/// POST /api/inbox/conversations/start (WhatsApp template first msg).
#[derive(Debug, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct StartConversationDto {
    /// Customer phone (required, <=30).
    pub phone: Option<String>,
    /// Specific WhatsApp connection.
    pub connection_id: Option<String>,
    /// Approved template name (default hello_world).
    pub template_name: Option<String>,
    /// Template language (default en_US).
    pub template_language: Option<String>,
    /// Customer display name.
    pub customer_name: Option<String>,
}

impl StartConversationDto {
    /// class-validator parity messages.
    pub fn validate(&self) -> Vec<String> {
        let mut e = Vec::new();
        check_required_string(&mut e, "phone", self.phone.as_deref(), 30);
        check_len(&mut e, "connectionId", self.connection_id.as_deref(), 100);
        check_len(&mut e, "templateName", self.template_name.as_deref(), 200);
        check_len(
            &mut e,
            "templateLanguage",
            self.template_language.as_deref(),
            20,
        );
        check_len(&mut e, "customerName", self.customer_name.as_deref(), 200);
        e
    }
}

/// POST reactions.
#[derive(Debug, Deserialize, Default)]
pub struct ReactDto {
    /// Emoji; empty removes.
    pub emoji: Option<String>,
}

/// PATCH message edit.
#[derive(Debug, Deserialize, Default)]
pub struct EditMessageDto {
    /// New body.
    pub body: Option<String>,
}

/// POST typing.
#[derive(Debug, Deserialize, Default)]
pub struct TypingDto {
    /// Defaults true.
    pub typing: Option<bool>,
}

/// POST handover.
#[derive(Debug, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct HandoverDto {
    /// pass/take/release provider thread control.
    pub action: Option<String>,
    /// Target app for pass.
    pub target_app_id: Option<String>,
    /// Internal reassignment; null unassigns.
    #[serde(default, deserialize_with = "present_option")]
    pub assigned_to_user_id: Option<Option<String>>,
}

impl HandoverDto {
    /// class-validator parity messages.
    pub fn validate(&self) -> Vec<String> {
        let mut e = Vec::new();
        if let Some(a) = &self.action
            && !["pass", "take", "release"].contains(&a.as_str())
        {
            e.push("action must be one of the following values: pass, take, release".into());
        }
        check_len(&mut e, "targetAppId", self.target_app_id.as_deref(), 100);
        if let Some(Some(id)) = &self.assigned_to_user_id {
            check_len(&mut e, "assignedToUserId", Some(id), 100);
        }
        e
    }
}

/// POST conversations/bulk.
#[derive(Debug, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct BulkDto {
    /// 1..=100 conversation ids.
    pub ids: Option<Vec<String>>,
    /// assign/status/markRead.
    pub action: Option<String>,
    /// For assign; null unassigns.
    #[serde(default, deserialize_with = "present_option")]
    pub assigned_to_user_id: Option<Option<String>>,
    /// For status.
    pub status: Option<String>,
}

impl BulkDto {
    /// class-validator parity messages.
    pub fn validate(&self) -> Vec<String> {
        let mut e = Vec::new();
        match &self.ids {
            None => e.push("ids should not be empty".into()),
            Some(ids) if ids.is_empty() => e.push("ids must contain at least 1 elements".into()),
            Some(ids) if ids.len() > 100 => {
                e.push("ids must contain no more than 100 elements".into())
            }
            _ => {}
        }
        match self.action.as_deref() {
            Some("assign" | "status" | "markRead") => {}
            _ => e.push(
                "action must be one of the following values: assign, status, markRead".into(),
            ),
        }
        if let Some(s) = &self.status
            && !["OPEN", "PENDING", "RESOLVED"].contains(&s.as_str())
        {
            e.push("status must be one of the following values: OPEN, PENDING, RESOLVED".into());
        }
        e
    }
}

/// Saved reply create/update (update: all optional).
#[derive(Debug, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct SavedReplyDto {
    /// Title <=120.
    pub title: Option<String>,
    /// Body <=10000.
    pub body: Option<String>,
    /// Channel or null = all channels.
    #[serde(default, deserialize_with = "present_option")]
    pub channel: Option<Option<String>>,
    /// Active flag.
    pub is_active: Option<bool>,
}

impl SavedReplyDto {
    /// Validation; `create` requires title+body.
    pub fn validate(&self, create: bool) -> Vec<String> {
        let mut e = Vec::new();
        if create {
            check_required_string(&mut e, "title", self.title.as_deref(), 120);
            check_required_string(&mut e, "body", self.body.as_deref(), 10000);
        } else {
            check_len(&mut e, "title", self.title.as_deref(), 120);
            check_len(&mut e, "body", self.body.as_deref(), 10000);
        }
        if let Some(Some(c)) = &self.channel
            && !["MESSENGER", "INSTAGRAM", "WHATSAPP", "TIKTOK", "WEBSITE"].contains(&c.as_str())
        {
            e.push("channel must be one of the following values: MESSENGER, INSTAGRAM, WHATSAPP, TIKTOK, WEBSITE".into());
        }
        e
    }
}

/// Auto-reply rule create/update.
#[derive(Debug, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct AutoReplyDto {
    /// Rule name <=120.
    pub name: Option<String>,
    /// Trigger keywords.
    pub trigger_keywords: Option<Vec<String>>,
    /// Reply body <=10000.
    pub reply_body: Option<String>,
    /// Channel or null = all.
    #[serde(default, deserialize_with = "present_option")]
    pub channel: Option<Option<String>>,
    /// Enabled (default false; tenant-configured only).
    pub is_enabled: Option<bool>,
}

impl AutoReplyDto {
    /// Validation; `create` requires name+replyBody.
    pub fn validate(&self, create: bool) -> Vec<String> {
        let mut e = Vec::new();
        if create {
            check_required_string(&mut e, "name", self.name.as_deref(), 120);
            check_required_string(&mut e, "replyBody", self.reply_body.as_deref(), 10000);
        } else {
            check_len(&mut e, "name", self.name.as_deref(), 120);
            check_len(&mut e, "replyBody", self.reply_body.as_deref(), 10000);
        }
        if let Some(Some(c)) = &self.channel
            && !["MESSENGER", "INSTAGRAM", "WHATSAPP", "TIKTOK", "WEBSITE"].contains(&c.as_str())
        {
            e.push("channel must be one of the following values: MESSENGER, INSTAGRAM, WHATSAPP, TIKTOK, WEBSITE".into());
        }
        e
    }
}

/// POST conversations/:id/tags.
#[derive(Debug, Deserialize, Default)]
pub struct AddTagDto {
    /// Tag name <=60.
    pub name: Option<String>,
    /// Tag color <=20.
    pub color: Option<String>,
}

/// POST messages/:id/media moderation.
#[derive(Debug, Deserialize, Default)]
pub struct MediaStatusDto {
    /// blocked | ok.
    pub status: Option<String>,
}

/// GET conversations query (all strings, Node controller mapping).
#[derive(Debug, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct ListConversationsQuery {
    /// Search text.
    pub search: Option<String>,
    /// Channel filter.
    pub channel: Option<String>,
    /// Connection filter.
    pub connection_id: Option<String>,
    /// Entity filter.
    pub sales_channel_entity_id: Option<String>,
    /// Entity filter alias.
    pub entity_id: Option<String>,
    /// Status filter.
    pub status: Option<String>,
    /// me/unassigned/<userId>.
    pub assigned: Option<String>,
    /// Work queue.
    pub queue: Option<String>,
    /// true/false.
    pub unread: Option<String>,
    /// Tag name.
    pub tag: Option<String>,
    /// Tag id.
    pub tag_id: Option<String>,
    /// Activity from.
    pub activity_from: Option<String>,
    /// Activity to.
    pub activity_to: Option<String>,
    /// Date from alias.
    pub date_from: Option<String>,
    /// Date to alias.
    pub date_to: Option<String>,
    /// matched/unmatched.
    pub customer_state: Option<String>,
    /// has_orders/no_orders.
    pub order_state: Option<String>,
    /// Sort.
    pub sort: Option<String>,
    /// Cursor.
    pub cursor: Option<String>,
    /// Limit (parseInt in Node).
    pub limit: Option<String>,
    /// Phase 7 source EcoMate Website filter (flag-gated).
    pub website_id: Option<String>,
}

impl ListConversationsQuery {
    /// Node limit: min(100, max(1, limit || 30)); NaN -> 30.
    pub fn limit(&self) -> i64 {
        let parsed = self
            .limit
            .as_deref()
            .and_then(|s| s.trim().parse::<i64>().ok())
            .filter(|n| *n != 0)
            .unwrap_or(30);
        parsed.clamp(1, 100)
    }
}
