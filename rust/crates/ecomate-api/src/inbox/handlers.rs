//! HTTP handlers: extract -> domain rules -> repo -> Node shape.
//! Guard chain (tenant/subscription/feature/roles/permissions) runs
//! in middleware before these, as in Node. Provider side-effects
//! (Meta/TikTok sends, typing, reactions, handover, enqueue, event
//! fanout) go through seams on [`InboxState`]; absent seam =
//! local-only honest behaviour, never a fake delivered.

use std::collections::HashMap;
use std::sync::Arc;

use axum::Json;
use axum::extract::{Extension, Query, State};
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use ecomate_core::error::HttpError;
use ecomate_db::{AccessMode, DbError, DbPool, TxOptions, with_tenant};
use ecomate_domain::catalog::{clamp_page, clamp_per_page};
use ecomate_domain::inbox::{
    Channel, ConversationStatus, InboxRuleError, base64url_encode, messaging_window,
    waiting_priority,
};
use serde::Deserialize;
use serde_json::{Value, json};
use sqlx::PgConnection;
use uuid::Uuid;

use super::customer_profile::customer_avatar_seed;
use super::dto::InboxActor;
use super::repo;
use crate::guard::can_use;
use crate::tenant_middleware::TenantContext;
use std::collections::HashSet;

/// Catalogue micro per inbox channel (Node assertChannelFeature,
/// previously not ported — INBOX-COVERAGE.md gap 4).
pub(crate) fn channel_feature(channel: Channel) -> &'static str {
    match channel {
        Channel::Messenger => "inbox_facebook",
        Channel::Instagram => "inbox_instagram",
        Channel::WhatsApp => "inbox_whatsapp",
        Channel::TikTok => "inbox_tiktok",
        Channel::Website => "inbox_website_chat",
    }
}

fn held(ctx: &TenantContext) -> HashSet<String> {
    ctx.record
        .features
        .clone()
        .unwrap_or_default()
        .into_iter()
        .collect()
}

/// System (console support) tenant holds every inbox micro
/// (domain SYSTEM_TENANT_INBOX_FEATURES); others need the held
/// feature plus its catalogue prerequisites (can_use).
pub(crate) fn channel_entitled(ctx: &TenantContext, channel: Channel) -> bool {
    ctx.is_system || ctx.record.is_system || can_use(&held(ctx), channel_feature(channel))
}

/// Website live chat needs BOTH the admin-side micro and the
/// storefront widget micro (Node websiteChatEnabled entitlement
/// leg, previously unchecked).
pub(crate) fn website_chat_entitled(ctx: &TenantContext) -> bool {
    ctx.is_system
        || ctx.record.is_system
        || (can_use(&held(ctx), "inbox_website_chat")
            && can_use(&held(ctx), "storefront_live_chat"))
}

pub(crate) fn assert_channel(ctx: &TenantContext, channel: Channel) -> Result<(), HttpError> {
    if channel_entitled(ctx, channel) {
        Ok(())
    } else {
        Err(HttpError::forbidden(format!(
            "Feature \"{}\" is not included in your plan",
            channel_feature(channel)
        )))
    }
}

/// Entitled channel wire values, for list filtering.
pub(crate) fn entitled_channel_values(ctx: &TenantContext) -> Vec<String> {
    Channel::ALL
        .into_iter()
        .filter(|c| channel_entitled(ctx, *c))
        .map(|c| c.as_str().to_string())
        .collect()
}

/// Event fanout seam (realtime lane): receives the Node event object.
pub type PublishFn = Arc<dyn Fn(Value) + Send + Sync>;
/// Outbound enqueue seam (worker lane): (tenant_id, message_id,
/// queued_generation). The generation (metadata.queuedAt) makes
/// the BullMQ job id deterministic per queueing: duplicate
/// enqueues dedupe, a FAILED retry stamps a new generation and
/// is a new job despite the retained failed one.
pub type EnqueueFn = Arc<dyn Fn(String, String, String) + Send + Sync>;

/// Shared inbox handler state.
pub struct InboxState {
    /// Tenant DB pool.
    pub db: Arc<DbPool>,
    /// Realtime publish seam; absent = no fanout (DB still truth).
    pub publish: Option<PublishFn>,
    /// Provider send enqueue seam; absent = QUEUED rows wait for the
    /// stuck-send sweep (Node D4 heal), never fake-sent.
    pub enqueue_send: Option<EnqueueFn>,
    /// Provider messaging seam present (reactions/typing/handover).
    pub provider_available: bool,
}

impl InboxState {
    pub(super) fn publish(&self, event: Value) {
        if let Some(p) = &self.publish {
            p(event);
        }
    }
}

/// Tx error wrapper for `with_tenant`.
#[derive(Debug)]
pub(super) struct ApiErr(pub(super) HttpError);

impl From<DbError> for ApiErr {
    fn from(_: DbError) -> Self {
        Self(HttpError::internal())
    }
}
impl From<HttpError> for ApiErr {
    fn from(e: HttpError) -> Self {
        Self(e)
    }
}
impl From<InboxRuleError> for ApiErr {
    fn from(e: InboxRuleError) -> Self {
        Self(HttpError::new(e.status, e.message))
    }
}

pub(super) fn err_response(e: &HttpError, path: &str) -> Response {
    let ts = time::OffsetDateTime::now_utc()
        .format(&time::format_description::well_known::Rfc3339)
        .unwrap_or_default();
    let status = StatusCode::from_u16(e.status).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR);
    (status, Json(e.body(path, &ts))).into_response()
}

pub(super) fn tenant_uuid(ctx: &TenantContext) -> Result<Uuid, HttpError> {
    Uuid::parse_str(&ctx.tenant_id).map_err(|_| HttpError::internal())
}

fn now_ms() -> i64 {
    time::OffsetDateTime::now_utc().unix_timestamp() * 1000
}

fn iso_to_ms(iso: &str) -> Option<i64> {
    time::OffsetDateTime::parse(iso, &time::format_description::well_known::Rfc3339)
        .ok()
        .map(|t| t.unix_timestamp() * 1000)
}

/// Node `conversationView`: tags flattened, account fields, waiting.
pub(super) fn conversation_view(mut row: Value) -> Value {
    let status = row["status"].as_str().unwrap_or("");
    // Canonical waiting anchor from SQL (first unreplied
    // customer inbound); unread/lastMessageAt diverge.
    let waiting_since_ms = row["waitingSinceAt"].as_str().and_then(iso_to_ms);
    let assigned = row["assignedToUserId"].as_str().is_some();
    let status_enum = match status {
        "PENDING" => ConversationStatus::Pending,
        "RESOLVED" => ConversationStatus::Resolved,
        _ => ConversationStatus::Open,
    };
    let (waiting, priority) = waiting_priority(status_enum, waiting_since_ms, assigned, now_ms());
    let conn = row["connection"].clone();
    row["accountName"] = conn["displayName"].clone();
    row["connectionStatus"] = conn["status"].clone();
    row["connectionExternalAccountId"] = conn["externalAccountId"].clone();
    row["salesChannelEntityId"] = if conn["salesChannelEntityId"].is_null() {
        conn["salesChannelEntity"]["id"].clone()
    } else {
        conn["salesChannelEntityId"].clone()
    };
    row["salesChannelEntityName"] = conn["salesChannelEntity"]["name"].clone();
    row["salesChannelEntityUsername"] = conn["salesChannelEntity"]["username"].clone();
    row["salesChannelEntityPhone"] = conn["salesChannelEntity"]["phone"].clone();
    row["waitingMinutes"] = json!(waiting);
    row["priority"] = json!(priority);
    // Meta messaging window (24h standard / 7d human-agent tag /
    // WhatsApp template-only) so every client can explain an old
    // conversation before the send fails at the provider.
    let channel = Channel::parse(row["channel"].as_str().unwrap_or("")).unwrap_or(Channel::Website);
    let last_inbound_ms = row["lastInboundAt"].as_str().and_then(iso_to_ms);
    row["messagingWindow"] = json!(messaging_window(channel, last_inbound_ms, now_ms()).as_str());
    if row.get("customerProfilePictureUrl").is_none() {
        row["customerProfilePictureUrl"] = Value::Null;
    }
    row["customerAvatarSeed"] = json!(customer_avatar_seed(&row));
    row
}

/// ALL attachments on a message for the wire. Messenger/Instagram
/// deliver several photos on ONE webhook message
/// (`message.attachments[]`); ingest stores them as
/// `metadata.attachments` (singular `metadata.attachment` = first,
/// kept for older clients). Exposing only the singular here made
/// a 3-photo message render as 1 photo in every client, even
/// though all 3 were stored. Legacy rows with only the singular
/// still surface as a one-element array.
pub fn wire_attachments(metadata: &Value, deleted: bool) -> Value {
    if deleted {
        return json!([]);
    }
    let raw: Vec<Value> = match metadata.get("attachments").and_then(Value::as_array) {
        Some(all) if !all.is_empty() => all.clone(),
        _ => match metadata.get("attachment") {
            Some(first) if !first.is_null() => vec![first.clone()],
            _ => Vec::new(),
        },
    };
    // Heal legacy rows (like stored kind=image + stickerId) and
    // dedupe singular/plural copies so one sticker renders once,
    // small — never a huge double photo (Boss 2027-01-01).
    let mut seen = std::collections::HashSet::new();
    let mut out = Vec::new();
    for mut a in raw {
        if a.get("stickerId").is_some_and(|v| !v.is_null()) {
            a["kind"] = json!("sticker");
        }
        let key = match a["stickerId"].as_str() {
            Some(id) if !id.is_empty() => format!("sticker:{id}"),
            _ => format!(
                "{}|{}",
                a["kind"].as_str().unwrap_or_default(),
                a["url"].as_str().unwrap_or_default()
            ),
        };
        if seen.insert(key) {
            out.push(a);
        }
    }
    Value::Array(out)
}

/// Node `realtimeMessage` wire shape from a message row JSON.
pub(super) fn realtime_message(row: &Value) -> Value {
    let metadata = if row["metadata"].is_object() {
        row["metadata"].clone()
    } else {
        json!({})
    };
    let deleted = !row["deletedAt"].is_null();
    let mut out = json!({
        "id": row["id"], "conversationId": row["conversationId"],
        "direction": row["direction"],
        "body": if deleted { json!("") } else { row["body"].clone() },
        "editedAt": row["editedAt"], "deletedAt": row["deletedAt"],
        "reactions": row.get("reactions").cloned().unwrap_or(json!([])),
        "quickReplies": metadata.get("quickReplies").cloned().unwrap_or(Value::Null),
        "template": metadata.get("template").cloned().unwrap_or(Value::Null),
        "status": row["status"], "lastError": row["lastError"],
        "mediaStatus": if row["mediaStatus"].is_null() { json!("ACTIVE") } else { row["mediaStatus"].clone() },
        "mediaExpiredAt": row["mediaExpiredAt"],
        "senderUserId": row["senderUserId"],
        "senderName": row.get("senderName").cloned().unwrap_or(Value::Null),
        "senderRole": row.get("senderRole").cloned().unwrap_or(Value::Null),
        "clientMessageId": metadata.get("clientMessageId").cloned().unwrap_or(Value::Null),
        "replyToMessageId": row["replyToMessageId"],
        "quoted": if !deleted && !row["replyToMessageId"].is_null()
            && row["quotedBody"].as_str().is_some_and(|s| !s.is_empty()) {
            json!({"messageId": row["replyToMessageId"], "body": row["quotedBody"],
                   "direction": row["quotedDirection"], "senderLabel": row["quotedSenderLabel"]})
        } else { Value::Null },
        "attachment": if deleted { Value::Null }
            else { metadata.get("attachment").cloned().unwrap_or(Value::Null) },
        "attachments": wire_attachments(&metadata, deleted),
        "catalog": if deleted { Value::Null }
            else { metadata.get("catalog").cloned().unwrap_or(Value::Null) },
        "catalogOrder": metadata.get("catalogOrder").cloned().unwrap_or(Value::Null),
        "createdAt": row["createdAt"],
    });
    if !row["updatedAt"].is_null() {
        out["updatedAt"] = row["updatedAt"].clone();
    }
    out
}

/// Attach sender names + reactions to message rows (batched, Node).
pub(super) async fn enrich_messages(
    conn: &mut PgConnection,
    tenant_id: &str,
    rows: Vec<Value>,
    customer_name: Option<&str>,
) -> Result<Vec<Value>, ApiErr> {
    if rows.is_empty() {
        return Ok(rows);
    }
    let staff_ids: Vec<String> = rows
        .iter()
        .filter_map(|r| r["senderUserId"].as_str().map(str::to_string))
        .collect();
    let names = repo::staff_names(conn, tenant_id, &staff_ids).await?;
    let name_map: HashMap<String, String> = names
        .into_iter()
        .map(|(id, f, l)| {
            let n = format!("{f} {l}").trim().to_string();
            (id, if n.is_empty() { "Staff".into() } else { n })
        })
        .collect();
    let ids: Vec<String> = rows
        .iter()
        .filter_map(|r| r["id"].as_str().map(str::to_string))
        .collect();
    let reactions = repo::reactions_for(conn, tenant_id, &ids).await?;
    let mut by_message: HashMap<String, Vec<Value>> = HashMap::new();
    for r in reactions {
        if let Some(mid) = r["messageId"].as_str() {
            let mut item = r.clone();
            if let Some(obj) = item.as_object_mut() {
                obj.remove("messageId");
            }
            by_message.entry(mid.to_string()).or_default().push(item);
        }
    }
    Ok(rows
        .into_iter()
        .map(|mut row| {
            if row["direction"] == "INBOUND" {
                row["senderName"] = json!(customer_name.unwrap_or("Customer"));
                row["senderRole"] = json!("customer");
            } else {
                let name = row["senderUserId"]
                    .as_str()
                    .and_then(|id| name_map.get(id))
                    .cloned()
                    .unwrap_or_else(|| "Staff".to_string());
                row["senderName"] = json!(name);
                row["senderRole"] = Value::Null;
            }
            let mid = row["id"].as_str().unwrap_or_default().to_string();
            row["reactions"] = json!(by_message.remove(&mid).unwrap_or_default());
            row
        })
        .collect())
}

/// Query for the staff product picker. Deliberately NOT the full
/// catalog query: `status`/`isActive` are not accepted, so a caller
/// cannot narrow (or widen to drafts) what the picker returns.
#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InboxProductsQuery {
    /// Free-text search over name/slug/sku.
    pub search: Option<String>,
    /// Page size (clamped in domain, same as catalog list).
    pub per_page: Option<i64>,
    /// Page number (offset path).
    pub page: Option<i64>,
}

/// GET /api/inbox/products — staff-only product picker for order
/// creation / send-catalog (route meta mirrors /api/inbox/overview:
/// non-public, superadmin/admin/employee, view_inbox).
///
/// Root cause this fixes: the pickers called the PUBLIC
/// `GET /api/products`, whose handler forces `isActive=true` +
/// `status=active` whenever the caller is not resolved as staff —
/// so inactive products never appeared, and a session that failed
/// to resolve silently degraded to the public catalogue instead of
/// erroring. Here the guard fails closed for anonymous/unresolved
/// callers, and the catalog repo runs with NO forced active/status
/// and `website_id: None` (staff see the tenant catalogue, never a
/// per-website filtered view). With status/isActive unset the repo
/// SQL ELSE branch is `status <> 'draft'`: published + inactive
/// (switch-OFF) products are included, drafts are excluded — an
/// order cannot be created from a draft. Same `{data, meta}` shape
/// as the catalog list; rows are unstripped staff rows.
pub async fn products(
    State(state): State<Arc<InboxState>>,
    Extension(ctx): Extension<Arc<TenantContext>>,
    Query(q): Query<InboxProductsQuery>,
) -> Response {
    let tid = match tenant_uuid(&ctx) {
        Ok(t) => t,
        Err(e) => return err_response(&e, "/api/inbox/products"),
    };
    let page = clamp_page(q.page);
    let per_page = clamp_per_page(q.per_page);
    let query = crate::catalog::ProductListQuery {
        page: Some(page),
        per_page: Some(per_page),
        search: q.search.filter(|s| !s.trim().is_empty()),
        ..Default::default()
    };
    let opts = TxOptions {
        access_mode: AccessMode::ReadOnly,
        ..TxOptions::default()
    };
    let result = with_tenant(&state.db, tid, opts, |conn| {
        Box::pin(async move {
            crate::catalog::list_products_repo(conn, tid, &query, page, per_page, None, false, None)
                .await
                .map_err(|e| ApiErr(e.0))
        })
    })
    .await;
    let (data, total) = match result {
        Ok(v) => v,
        Err(ApiErr(e)) => return err_response(&e, "/api/inbox/products"),
    };
    let has_more = page * per_page < total;
    Json(json!({
        "data": data,
        "meta": {
            "total": total, "page": page, "perPage": per_page,
            "totalPages": (total + per_page - 1) / per_page,
            "nextCursor": if has_more { json!((page + 1).to_string()) } else { Value::Null },
            "hasMore": has_more,
        }
    }))
    .into_response()
}

/// GET /api/inbox/overview
pub async fn overview(
    State(state): State<Arc<InboxState>>,
    Extension(ctx): Extension<Arc<TenantContext>>,
    actor: Option<Extension<InboxActor>>,
) -> Response {
    let user = actor.and_then(|Extension(a)| a.user_id);
    let tid = match tenant_uuid(&ctx) {
        Ok(t) => t,
        Err(e) => return err_response(&e, "/api/inbox/overview"),
    };
    let tenant_id = tid.to_string();
    let opts = TxOptions {
        access_mode: AccessMode::ReadOnly,
        ..TxOptions::default()
    };
    let entitled = entitled_channel_values(&ctx);
    let result = with_tenant(&state.db, tid, opts, |conn| {
        Box::pin(async move {
            repo::overview(conn, &tenant_id, user.as_deref(), &entitled)
                .await
                .map_err(ApiErr::from)
        })
    })
    .await;
    let value = match result {
        Ok(v) => v,
        Err(ApiErr(e)) => return err_response(&e, "/api/inbox/overview"),
    };
    Json(value).into_response()
}

/// GET /api/inbox/channels — one row per account, placeholder when none.
pub async fn list_channels(
    State(state): State<Arc<InboxState>>,
    Extension(ctx): Extension<Arc<TenantContext>>,
) -> Response {
    let tid = match tenant_uuid(&ctx) {
        Ok(t) => t,
        Err(e) => return err_response(&e, "/api/inbox/channels"),
    };
    let tenant_id = tid.to_string();
    let opts = TxOptions {
        access_mode: AccessMode::ReadOnly,
        ..TxOptions::default()
    };
    let result = with_tenant(&state.db, tid, opts, |conn| {
        Box::pin(async move {
            repo::list_connections(conn, &tenant_id)
                .await
                .map_err(ApiErr::from)
        })
    })
    .await;
    let rows = match result {
        Ok(v) => v,
        Err(ApiErr(e)) => return err_response(&e, "/api/inbox/channels"),
    };
    let mut out: Vec<Value> = Vec::new();
    for channel in Channel::ALL
        .into_iter()
        .filter(|c| channel_entitled(&ctx, *c))
    {
        let mine: Vec<&Value> = rows
            .iter()
            .filter(|r| r["channel"] == channel.as_str())
            .collect();
        if mine.is_empty() {
            out.push(channel_state(channel, None));
        } else {
            for row in mine {
                out.push(channel_state(channel, Some(row)));
            }
        }
    }
    Json(out).into_response()
}

/// Node `channelState` (credentialRef never exposed).
pub(super) fn channel_state(channel: Channel, conn: Option<&Value>) -> Value {
    let get = |k: &str| conn.map(|c| c[k].clone()).unwrap_or(Value::Null);
    json!({
        "channel": channel.as_str(),
        "status": conn.map(|c| c["status"].clone()).unwrap_or(json!("NOT_CONFIGURED")),
        "isConnected": conn.is_some_and(|c| c["status"] == "CONNECTED"),
        "connectionId": get("id"),
        "externalAccountId": get("externalAccountId"),
        "displayName": get("displayName"),
        "lastError": get("lastError"),
        "connectedAt": get("connectedAt"),
        "salesChannelEntityId": get("salesChannelEntityId"),
        "salesChannelEntity": get("salesChannelEntity"),
    })
}

/// POST /api/inbox/channels/website/enable|disable
pub async fn set_website(
    State(state): State<Arc<InboxState>>,
    Extension(ctx): Extension<Arc<TenantContext>>,
    enable: bool,
) -> Response {
    if enable && !website_chat_entitled(&ctx) {
        return err_response(
            &HttpError::forbidden("Feature \"inbox_website_chat\" is not included in your plan"),
            "/api/inbox/channels/website",
        );
    }
    let status = if enable { "CONNECTED" } else { "DISCONNECTED" };
    let tid = match tenant_uuid(&ctx) {
        Ok(t) => t,
        Err(e) => return err_response(&e, "/api/inbox/channels/website"),
    };
    let tenant_id = tid.to_string();
    let result = with_tenant(&state.db, tid, TxOptions::default(), |conn| {
        Box::pin(async move {
            repo::upsert_website_connection(conn, &tenant_id, status)
                .await
                .map_err(ApiErr::from)
        })
    })
    .await;
    let row = match result {
        Ok(v) => v,
        Err(ApiErr(e)) => return err_response(&e, "/api/inbox/channels/website"),
    };
    Json(channel_state(Channel::Website, Some(&row))).into_response()
}

/// POST /api/inbox/realtime-ticket — 60s HMAC socket ticket.
/// Secret chain OAUTH_STATE_SECRET -> APP_ENCRYPTION_KEY ->
/// LICENSE_ENCRYPTION_KEY; absent = fail closed (Node throws 500).
pub async fn realtime_ticket(
    Extension(ctx): Extension<Arc<TenantContext>>,
    actor: Option<Extension<InboxActor>>,
) -> Response {
    let actor = actor.map(|Extension(a)| a).unwrap_or_default();
    let Some(user_id) = actor.user_id else {
        return err_response(&HttpError::internal(), "/api/inbox/realtime-ticket");
    };
    let payload = json!({
        "kind": "inbox-socket", "tenantId": ctx.tenant_id,
        "actor": "admin", "userId": user_id,
        "permissions": actor.permissions,
        "nonce": Uuid::new_v4().to_string(),
        "exp": now_ms() + 60_000,
    });
    match sign_token(&payload) {
        Some(ticket) => Json(json!({"ticket": ticket, "expiresInSeconds": 60})).into_response(),
        None => err_response(&HttpError::internal(), "/api/inbox/realtime-ticket"),
    }
}

/// Node `sign` in inbox-state.ts: base64url(JSON).base64url(HMAC).
pub(super) fn sign_token(payload: &Value) -> Option<String> {
    use hmac::{Hmac, KeyInit, Mac};
    let secret = [
        "OAUTH_STATE_SECRET",
        "APP_ENCRYPTION_KEY",
        "LICENSE_ENCRYPTION_KEY",
    ]
    .into_iter()
    .filter_map(|k| std::env::var(k).ok())
    .find(|v| !v.trim().is_empty())?;
    let body = base64url_encode(payload.to_string().as_bytes());
    let mut mac = Hmac::<sha2::Sha256>::new_from_slice(secret.as_bytes()).ok()?;
    mac.update(body.as_bytes());
    let sig = base64url_encode(&mac.finalize().into_bytes());
    Some(format!("{body}.{sig}"))
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]
mod wire_attachment_tests {
    use super::*;

    #[test]
    fn multi_photo_message_exposes_every_attachment() {
        // 3 photos on one Messenger message: ingest stored all 3 in
        // metadata.attachments, singular = first. The wire must
        // carry all 3 (regression: only `attachment` was exposed,
        // so clients rendered exactly 1).
        let metadata = json!({
            "attachment": {"kind": "image", "url": "https://cdn/1.jpg"},
            "attachments": [
                {"kind": "image", "url": "https://cdn/1.jpg"},
                {"kind": "image", "url": "https://cdn/2.jpg"},
                {"kind": "image", "url": "https://cdn/3.jpg"},
            ],
        });
        let wire = realtime_message(&json!({
            "id": "m1", "conversationId": "c1", "direction": "INBOUND",
            "body": "[image]", "metadata": metadata,
        }));
        let all = wire["attachments"].as_array().expect("attachments array");
        assert_eq!(all.len(), 3);
        assert_eq!(all[2]["url"], "https://cdn/3.jpg");
        // Singular stays for older clients.
        assert_eq!(wire["attachment"]["url"], "https://cdn/1.jpg");
    }

    #[test]
    fn like_sticker_heals_kind_and_dedupes() {
        let metadata = json!({
            "attachment": {"kind": "image", "url": "https://cdn/like.png",
                           "stickerId": "369239263222822"},
            "attachments": [
                {"kind": "image", "url": "https://cdn/like.png",
                 "stickerId": "369239263222822"},
                {"kind": "sticker", "url": "https://cdn/like.png",
                 "stickerId": "369239263222822"},
            ],
        });
        let wire = wire_attachments(&metadata, false);
        let all = wire.as_array().expect("array");
        assert_eq!(all.len(), 1);
        assert_eq!(all[0]["kind"], "sticker");
    }

    #[test]
    fn legacy_singular_only_row_surfaces_as_one_element_array() {
        let metadata = json!({"attachment": {"kind": "image", "url": "https://cdn/1.jpg"}});
        assert_eq!(
            wire_attachments(&metadata, false).as_array().map(Vec::len),
            Some(1)
        );
        assert_eq!(wire_attachments(&json!({}), false), json!([]));
        assert_eq!(wire_attachments(&metadata, true), json!([]));
    }
}
