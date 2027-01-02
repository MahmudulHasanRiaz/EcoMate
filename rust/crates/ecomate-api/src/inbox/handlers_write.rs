//! Conversation/message write handlers (split from handlers_ops.rs).

use std::collections::HashMap;
use std::sync::Arc;

use axum::Json;
use axum::extract::{Extension, Path, State};
use axum::response::{IntoResponse, Response};
use ecomate_core::error::HttpError;
use ecomate_db::{AccessMode, TxOptions, with_tenant};
use ecomate_domain::inbox::{
    Channel, ConversationStatus, Direction, validate_conversation_update, validate_delete,
    validate_edit, validate_handover, validate_reaction,
};
use serde_json::{Value, json};

use super::dto::{
    BulkDto, EditMessageDto, HandoverDto, InboxActor, MediaStatusDto, ReactDto, TypingDto,
    UpdateConversationDto,
};
use super::handlers::{
    ApiErr, InboxState, conversation_view, enrich_messages, entitled_channel_values, err_response,
    realtime_message, tenant_uuid,
};
use super::repo;
use super::repo_list;
use super::repo_write;
use crate::tenant_middleware::TenantContext;

fn validation(errors: Vec<String>, path: &str) -> Response {
    err_response(&HttpError::validation(errors), path)
}

fn not_found(message: &str, path: &str) -> Response {
    err_response(&HttpError::not_found(message), path)
}

/// Membership map when assigning to a user (fail closed);
/// unassign / status / read paths never need central auth.
async fn assignee_roles(
    tenant_id: &str,
    assigned: Option<&Option<String>>,
) -> Result<Option<HashMap<String, String>>, HttpError> {
    match assigned {
        Some(Some(_)) => crate::users::member_roles(tenant_id)
            .await
            .map(Some)
            .map_err(|e| e.0),
        _ => Ok(None),
    }
}

/// PATCH /api/inbox/conversations/:id
pub async fn update_conversation(
    State(state): State<Arc<InboxState>>,
    Extension(ctx): Extension<Arc<TenantContext>>,
    actor: Option<Extension<InboxActor>>,
    Path(id): Path<String>,
    Json(dto): Json<UpdateConversationDto>,
) -> Response {
    let path = "/api/inbox/conversations";
    let errors = dto.validate();
    if !errors.is_empty() {
        return validation(errors, path);
    }
    let status = dto.status.as_deref().and_then(|s| match s {
        "OPEN" => Some(ConversationStatus::Open),
        "PENDING" => Some(ConversationStatus::Pending),
        "RESOLVED" => Some(ConversationStatus::Resolved),
        _ => None,
    });
    if let Err(e) =
        validate_conversation_update(dto.assigned_to_user_id.is_some(), status, dto.mark_read)
    {
        return err_response(&HttpError::new(e.status, e.message), path);
    }
    let tid = match tenant_uuid(&ctx) {
        Ok(t) => t,
        Err(e) => return err_response(&e, path),
    };
    let tenant_id = tid.to_string();
    let roles = match assignee_roles(&tenant_id, dto.assigned_to_user_id.as_ref()).await {
        Ok(r) => r,
        Err(e) => return err_response(&e, path),
    };
    let assigned_owned = dto.assigned_to_user_id.clone();
    let status_owned = dto.status.clone();
    let actor_user_id = actor.and_then(|Extension(a)| a.user_id);
    let mark_read = dto.mark_read;
    let id_in = id.clone();
    let result = with_tenant(&state.db, tid, TxOptions::default(), |conn| {
        Box::pin(async move {
            let assigned = assigned_owned.as_ref().map(|a| a.as_deref());
            let id = &id_in;
            let Some(guard) = repo::conversation_guard(conn, &tenant_id, id).await? else {
                return Err(ApiErr(HttpError::not_found("Conversation not found")));
            };
            if let (Some(Some(uid)), Some(roles)) = (assigned, &roles)
                && !repo::assignee_is_staff(conn, &tenant_id, uid, roles).await?
            {
                return Err(ApiErr(HttpError::not_found("Assignee not found")));
            }
            repo_write::update_conversation(
                conn,
                &tenant_id,
                id,
                assigned,
                status_owned.as_deref(),
                mark_read == Some(true),
                actor_user_id.as_deref(),
            )
            .await?;
            let updated = repo::conversation_by_id(conn, &tenant_id, id)
                .await?
                .ok_or_else(|| ApiErr(HttpError::internal()))?;
            Ok::<_, ApiErr>((guard.1, updated))
        })
    })
    .await;
    let (channel, updated) = match result {
        Ok(v) => v,
        Err(ApiErr(e)) => return err_response(&e, path),
    };
    if dto.mark_read == Some(true) {
        state.publish(json!({
            "type": "inbox.read", "tenantId": ctx.tenant_id,
            "conversationId": id, "channel": channel, "actor": "admin",
        }));
    }
    state.publish(json!({
        "type": "inbox.updated", "tenantId": ctx.tenant_id,
        "conversationId": id, "channel": channel,
    }));
    Json(conversation_view(updated)).into_response()
}

/// POST /api/inbox/conversations/bulk
pub async fn bulk_conversations(
    State(state): State<Arc<InboxState>>,
    Extension(ctx): Extension<Arc<TenantContext>>,
    actor: Option<Extension<InboxActor>>,
    Json(dto): Json<BulkDto>,
) -> Response {
    let path = "/api/inbox/conversations/bulk";
    let errors = dto.validate();
    if !errors.is_empty() {
        return validation(errors, path);
    }
    let ids = match ecomate_domain::inbox::clean_bulk_ids(dto.ids.as_deref().unwrap_or(&[])) {
        Ok(v) => v,
        Err(e) => return err_response(&HttpError::new(e.status, e.message), path),
    };
    let action = dto.action.as_deref().unwrap_or("");
    // Node action-leg guards.
    if action == "assign" && dto.assigned_to_user_id.is_none() {
        return err_response(
            &HttpError::bad_request("assignedToUserId is required for assign"),
            path,
        );
    }
    if action == "status" && dto.status.is_none() {
        return err_response(&HttpError::bad_request("status is required"), path);
    }
    let tid = match tenant_uuid(&ctx) {
        Ok(t) => t,
        Err(e) => return err_response(&e, path),
    };
    let tenant_id = tid.to_string();
    let roles = if action == "assign" {
        match assignee_roles(&tenant_id, dto.assigned_to_user_id.as_ref()).await {
            Ok(r) => r,
            Err(e) => return err_response(&e, path),
        }
    } else {
        None
    };
    let requested = ids.len();
    let assigned_owned = dto.assigned_to_user_id.clone();
    let status_owned = dto.status.clone();
    let actor_user_id = actor.and_then(|Extension(a)| a.user_id);
    let action = action.to_string();
    let result = with_tenant(&state.db, tid, TxOptions::default(), |conn| {
        Box::pin(async move {
            let assigned = assigned_owned.as_ref().map(|a| a.as_deref());
            let action = action.as_str();
            if action == "assign"
                && let (Some(Some(uid)), Some(roles)) = (assigned, &roles)
                && !repo::assignee_is_staff(conn, &tenant_id, uid, roles).await?
            {
                return Err(ApiErr(HttpError::not_found("Assignee not found")));
            }
            repo_write::bulk_update(
                conn,
                &tenant_id,
                &ids,
                action,
                assigned,
                status_owned.as_deref(),
                actor_user_id.as_deref(),
            )
            .await
            .map_err(ApiErr::from)
        })
    })
    .await;
    let updated = match result {
        Ok(v) => v,
        Err(ApiErr(e)) => return err_response(&e, path),
    };
    state.publish(json!({"type": "inbox.updated", "tenantId": ctx.tenant_id}));
    Json(json!({"updated": updated, "requested": requested})).into_response()
}

/// Provider reaction request for one channel: (Graph path, body).
/// `None` = no provider reaction API wired for the channel
/// (website/internal-note are local by definition; TikTok's
/// reaction shape is not in evidence, never fake it).
///
/// Messenger/Instagram (Meta Send API, sender actions): a
/// reaction is its OWN request — `sender_action: react|unreact`
/// with `payload: {message_id, reaction}` (emoji nested inside
/// `payload`, no `message`/`messaging_type` sibling) to
/// `POST /{page-or-ig-id}/messages` with the connection's
/// Page/IG token, `recipient.id` = PSID/IGSID and
/// `payload.message_id` = the provider `mid`. Empty emoji =
/// `unreact` with `message_id` only. Same endpoint + token the
/// worker message send already proves for both channels.
/// WhatsApp Cloud: `type: reaction` with
/// `reaction: {message_id, emoji}` (empty emoji removes).
fn provider_reaction_request(
    channel: &str,
    account_id: &str,
    recipient_id: &str,
    external_message_id: &str,
    emoji: &str,
) -> Option<(String, Value)> {
    match channel {
        "MESSENGER" | "INSTAGRAM" => {
            let mut payload = json!({"message_id": external_message_id});
            if !emoji.is_empty() {
                payload["reaction"] = json!(emoji);
            }
            Some((
                format!("{account_id}/messages"),
                json!({
                    "recipient": {"id": recipient_id},
                    "sender_action": if emoji.is_empty() { "unreact" } else { "react" },
                    "payload": payload,
                }),
            ))
        }
        "WHATSAPP" => Some((
            format!("{account_id}/messages"),
            json!({
                "messaging_product": "whatsapp",
                "recipient_type": "individual",
                "to": recipient_id,
                "type": "reaction",
                "reaction": {"message_id": external_message_id, "emoji": emoji},
            }),
        )),
        _ => None,
    }
}

/// Deliver one staff reaction to the provider. Errors are
/// staff-facing and carry Meta's own message (never the token):
/// the caller records NOTHING locally on failure, so the app
/// never shows a reaction the recipient cannot see.
async fn deliver_provider_reaction(
    channel: &str,
    conversation: &Value,
    connection: &Value,
    message: &Value,
    emoji: &str,
) -> Result<(), HttpError> {
    let field = |row: &Value, key: &str| {
        row[key]
            .as_str()
            .map(str::trim)
            .filter(|v| !v.is_empty())
            .map(str::to_string)
    };
    let external_message_id = field(message, "externalMessageId").ok_or_else(|| {
        HttpError::conflict(
            "This message has no provider id yet, so the customer cannot see a reaction on it",
        )
    })?;
    let recipient_id = field(conversation, "externalThreadId")
        .ok_or_else(|| HttpError::conflict("Conversation has no provider thread id"))?;
    if connection.is_null() || connection["status"].as_str() != Some("CONNECTED") {
        return Err(HttpError::conflict(
            "Channel is not connected, so the reaction cannot be delivered",
        ));
    }
    let account_id = field(connection, "externalAccountId")
        .ok_or_else(|| HttpError::conflict("Channel connection has no provider account id"))?;
    let token = super::customer_profile::decrypt_connection_token(connection)
        .ok_or_else(|| HttpError::conflict("Channel token unavailable; reconnect the channel"))?;
    let Some((path, body)) = provider_reaction_request(
        channel,
        &account_id,
        &recipient_id,
        &external_message_id,
        emoji,
    ) else {
        return Err(HttpError::conflict(
            "Reactions cannot be delivered on this channel",
        ));
    };
    let client = reqwest::Client::builder()
        .timeout(std::time::Duration::from_secs(15))
        .build()
        .map_err(|_| HttpError::internal())?;
    let response = client
        .post(format!("https://graph.facebook.com/v21.0/{path}"))
        .bearer_auth(token)
        .json(&body)
        .send()
        .await
        .map_err(|_| HttpError::new(502, "Reaction was not delivered: provider unreachable"))?;
    let status = response.status().as_u16();
    if (200..300).contains(&status) {
        return Ok(());
    }
    let body: Value = response.json().await.unwrap_or(Value::Null);
    let detail = body
        .pointer("/error/message")
        .and_then(Value::as_str)
        .unwrap_or("provider refused the reaction");
    tracing::warn!(channel, status, "provider reaction refused");
    Err(HttpError::new(
        502,
        format!("Reaction was not delivered: {detail}"),
    ))
}

/// POST .../messages/:messageId/reactions
pub async fn react_to_message(
    State(state): State<Arc<InboxState>>,
    Extension(ctx): Extension<Arc<TenantContext>>,
    actor: Option<Extension<InboxActor>>,
    Path((id, message_id)): Path<(String, String)>,
    Json(dto): Json<ReactDto>,
) -> Response {
    let path = "/api/inbox/conversations/messages/reactions";
    let user_id = actor.and_then(|Extension(a)| a.user_id);
    let tid = match tenant_uuid(&ctx) {
        Ok(t) => t,
        Err(e) => return err_response(&e, path),
    };
    let tenant_id = tid.to_string();
    let entitled = entitled_channel_values(&ctx);
    // Leg 1 (read): validate + load the provider target rows.
    // Nothing is recorded yet — a provider reaction that Meta
    // refuses must not appear in the staff UI as delivered
    // (the old local-only seam did exactly that: recipient never
    // saw the reaction, staff did).
    let (id_in, message_in, user_in, tenant_in) = (
        id.clone(),
        message_id.clone(),
        user_id.clone(),
        tenant_id.clone(),
    );
    let result = with_tenant(&state.db, tid, TxOptions::default(), |conn| {
        Box::pin(async move {
            let (id, message_id, user_id, tenant_id) = (&id_in, &message_in, &user_in, &tenant_in);
            let Some(guard) = repo::conversation_guard(conn, tenant_id, id).await? else {
                return Err(ApiErr(HttpError::not_found("Conversation not found")));
            };
            let Some(message) = repo_list::message_by_id(conn, tenant_id, id, message_id).await?
            else {
                return Err(ApiErr(HttpError::not_found("Message not found")));
            };
            let emoji = validate_reaction(
                user_id.as_deref(),
                dto.emoji.as_deref().unwrap_or(""),
                !message["deletedAt"].is_null(),
            )
            .map_err(ApiErr::from)?;
            let target = repo_write::reaction_target(conn, tenant_id, id, message_id).await?;
            Ok::<_, ApiErr>((guard.1, message, emoji, target))
        })
    })
    .await;
    let (channel, message, emoji, target) = match result {
        Ok(v) => v,
        Err(ApiErr(e)) => return err_response(&e, path),
    };
    // Leg 2: provider delivery for real channels. Website chat
    // and internal notes are local by definition (the visitor /
    // staff see the recorded row); TikTok has no evidenced
    // reaction API, so it stays local with providerDelivered
    // false instead of a fake send.
    let local_only =
        channel == "WEBSITE" || message["direction"] == "INTERNAL_NOTE" || channel == "TIKTOK";
    let provider_delivered = if local_only {
        channel != "TIKTOK" || message["direction"] == "INTERNAL_NOTE"
    } else {
        if !entitled.iter().any(|c| c == &channel) {
            return err_response(
                &HttpError::forbidden("Feature is not included in your plan"),
                path,
            );
        }
        let Some((target_message, conversation, connection)) = &target else {
            return err_response(&HttpError::not_found("Message not found"), path);
        };
        match deliver_provider_reaction(&channel, conversation, connection, target_message, &emoji)
            .await
        {
            Ok(()) => true,
            Err(e) => return err_response(&e, path),
        }
    };
    // Leg 3 (write): record locally only after the provider
    // accepted (re-reacting the same emoji is idempotent at
    // Meta, so a retry after a DB failure here still heals).
    let (id_in, message_in, user_in, emoji_in, tenant_in) = (
        id.clone(),
        message_id.clone(),
        user_id.clone(),
        emoji.clone(),
        tenant_id.clone(),
    );
    let result = with_tenant(&state.db, tid, TxOptions::default(), |conn| {
        Box::pin(async move {
            let (id, message_id, user_id, emoji, tenant_id) =
                (&id_in, &message_in, &user_in, &emoji_in, &tenant_in);
            let Some(message) = repo_list::message_by_id(conn, tenant_id, id, message_id).await?
            else {
                return Err(ApiErr(HttpError::not_found("Message not found")));
            };
            if !message["deletedAt"].is_null() {
                return Err(ApiErr(HttpError::bad_request(
                    "Cannot react to a deleted message",
                )));
            }
            let uid = user_id.clone().unwrap_or_default();
            repo_write::record_reaction(conn, tenant_id, message_id, &uid, emoji).await?;
            let reactions =
                repo::reactions_for(conn, tenant_id, std::slice::from_ref(message_id)).await?;
            let reactions: Vec<Value> = reactions
                .into_iter()
                .map(|mut r| {
                    if let Some(obj) = r.as_object_mut() {
                        obj.remove("messageId");
                    }
                    r
                })
                .collect();
            Ok::<_, ApiErr>(reactions)
        })
    })
    .await;
    let reactions = match result {
        Ok(v) => v,
        Err(ApiErr(e)) => return err_response(&e, path),
    };
    state.publish(json!({
        "type": "inbox.reaction", "tenantId": ctx.tenant_id,
        "conversationId": id, "channel": channel, "actor": "admin",
        "internal": message["direction"] == "INTERNAL_NOTE",
        "messageId": message_id,
        "reaction": {"emoji": emoji, "actorType": "STAFF",
                     "actorKey": user_id, "actorUserId": user_id,
                     "removed": emoji.is_empty()},
        "reactions": reactions,
    }));
    Json(json!({
        "messageId": message_id,
        "emoji": if emoji.is_empty() { Value::Null } else { json!(emoji) },
        "reactions": reactions,
        "providerDelivered": provider_delivered,
    }))
    .into_response()
}

/// PATCH .../messages/:messageId (edit, website only)
pub async fn edit_message(
    State(state): State<Arc<InboxState>>,
    Extension(ctx): Extension<Arc<TenantContext>>,
    actor: Option<Extension<InboxActor>>,
    Path((id, message_id)): Path<(String, String)>,
    Json(dto): Json<EditMessageDto>,
) -> Response {
    mutate_message(state, ctx, actor, id, message_id, "edit", dto.body).await
}

/// DELETE .../messages/:messageId (soft-delete, website only)
pub async fn delete_message(
    State(state): State<Arc<InboxState>>,
    Extension(ctx): Extension<Arc<TenantContext>>,
    actor: Option<Extension<InboxActor>>,
    Path((id, message_id)): Path<(String, String)>,
) -> Response {
    mutate_message(state, ctx, actor, id, message_id, "delete", None).await
}

async fn mutate_message(
    state: Arc<InboxState>,
    ctx: Arc<TenantContext>,
    actor: Option<Extension<InboxActor>>,
    id: String,
    message_id: String,
    kind: &'static str,
    body: Option<String>,
) -> Response {
    let path = "/api/inbox/conversations/messages";
    let user_id = actor.and_then(|Extension(a)| a.user_id);
    let tid = match tenant_uuid(&ctx) {
        Ok(t) => t,
        Err(e) => return err_response(&e, path),
    };
    let tenant_id = tid.to_string();
    let id_in = id.clone();
    let result = with_tenant(&state.db, tid, TxOptions::default(), |conn| {
        Box::pin(async move {
            let id = &id_in;
            let Some(guard) = repo::conversation_guard(conn, &tenant_id, id).await? else {
                return Err(ApiErr(HttpError::not_found("Conversation not found")));
            };
            let Some(message) = repo_list::message_by_id(conn, &tenant_id, id, &message_id).await?
            else {
                return Err(ApiErr(HttpError::not_found("Message not found")));
            };
            let channel = Channel::parse(&guard.1).map_err(|_| ApiErr(HttpError::internal()))?;
            let direction = Direction::parse(message["direction"].as_str().unwrap_or(""))
                .unwrap_or(Direction::Inbound);
            let sender = message["senderUserId"].as_str();
            let deleted = !message["deletedAt"].is_null();
            let (new_body, preview) = if kind == "edit" {
                let validated = validate_edit(
                    channel,
                    direction,
                    sender,
                    user_id.as_deref(),
                    deleted,
                    body.as_deref().unwrap_or(""),
                )
                .map_err(ApiErr::from)?;
                (validated.clone(), validated)
            } else {
                validate_delete(channel, direction, sender, user_id.as_deref(), deleted)
                    .map_err(ApiErr::from)?;
                (String::new(), "Message deleted".to_string())
            };
            let updated = repo_write::mutate_message(
                conn,
                &tenant_id,
                id,
                &message_id,
                kind,
                &new_body,
                &preview,
            )
            .await?;
            let enriched = enrich_messages(conn, &tenant_id, vec![updated], None).await?;
            Ok::<_, ApiErr>((guard.1, enriched[0].clone()))
        })
    })
    .await;
    let (channel, message) = match result {
        Ok(v) => v,
        Err(ApiErr(e)) => return err_response(&e, path),
    };
    let wire = realtime_message(&message);
    state.publish(json!({
        "type": "inbox.message-updated", "tenantId": ctx.tenant_id,
        "conversationId": id, "channel": channel, "actor": "admin",
        "internal": message["direction"] == "INTERNAL_NOTE",
        "messageId": wire["id"], "message": wire,
    }));
    state.publish(json!({
        "type": "inbox.updated", "tenantId": ctx.tenant_id,
        "conversationId": id, "channel": channel,
    }));
    Json(wire).into_response()
}

/// POST .../messages/:messageId/media (moderation)
pub async fn set_message_media_status(
    State(state): State<Arc<InboxState>>,
    Extension(ctx): Extension<Arc<TenantContext>>,
    actor: Option<Extension<InboxActor>>,
    Path((id, message_id)): Path<(String, String)>,
    Json(dto): Json<MediaStatusDto>,
) -> Response {
    let path = "/api/inbox/conversations/messages/media";
    let status_owned = dto.status.clone().unwrap_or_default();
    let status = status_owned.as_str();
    if status != "blocked" && status != "ok" {
        return err_response(
            &HttpError::bad_request("status must be 'blocked' or 'ok'"),
            path,
        );
    }
    let user_id = actor.and_then(|Extension(a)| a.user_id);
    let tid = match tenant_uuid(&ctx) {
        Ok(t) => t,
        Err(e) => return err_response(&e, path),
    };
    let tenant_id = tid.to_string();
    let id_in = id.clone();
    let result = with_tenant(&state.db, tid, TxOptions::default(), |conn| {
        Box::pin(async move {
            let id = &id_in;
            let status = status_owned.as_str();
            if repo::conversation_guard(conn, &tenant_id, id)
                .await?
                .is_none()
            {
                return Err(ApiErr(HttpError::not_found("Conversation not found")));
            }
            let Some(message) = repo_list::message_by_id(conn, &tenant_id, id, &message_id).await?
            else {
                return Err(ApiErr(HttpError::not_found("Message not found")));
            };
            if message["metadata"]["attachment"]["url"].is_null() {
                return Err(ApiErr(HttpError::bad_request("That message has no media")));
            }
            let updated =
                repo_write::set_media_status(conn, &tenant_id, id, &message_id, status).await?;
            let _ = repo_write::audit(
                conn,
                &tenant_id,
                if status == "blocked" {
                    "inbox.message.media.blocked"
                } else {
                    "inbox.message.media.restored"
                },
                None,
                Some(&message_id),
                user_id.as_deref(),
            )
            .await;
            let enriched = enrich_messages(conn, &tenant_id, vec![updated], None).await?;
            Ok::<_, ApiErr>(enriched[0].clone())
        })
    })
    .await;
    let message = match result {
        Ok(v) => v,
        Err(ApiErr(e)) => return err_response(&e, path),
    };
    state.publish(json!({
        "type": "inbox.updated", "tenantId": ctx.tenant_id,
        "conversationId": id,
    }));
    Json(realtime_message(&message)).into_response()
}

/// POST /api/inbox/conversations/:id/typing
pub async fn send_typing(
    State(state): State<Arc<InboxState>>,
    Extension(ctx): Extension<Arc<TenantContext>>,
    actor: Option<Extension<InboxActor>>,
    Path(id): Path<String>,
    Json(dto): Json<TypingDto>,
) -> Response {
    let path = "/api/inbox/conversations/typing";
    let typing = dto.typing.unwrap_or(true);
    let user_id = actor.and_then(|Extension(a)| a.user_id);
    let tid = match tenant_uuid(&ctx) {
        Ok(t) => t,
        Err(e) => return err_response(&e, path),
    };
    let tenant_id = tid.to_string();
    let opts = TxOptions {
        access_mode: AccessMode::ReadOnly,
        ..TxOptions::default()
    };
    let id_in = id.clone();
    let result = with_tenant(&state.db, tid, opts, |conn| {
        Box::pin(async move {
            repo::conversation_guard(conn, &tenant_id, &id_in)
                .await
                .map_err(ApiErr::from)
        })
    })
    .await;
    let guard = match result {
        Ok(Some(g)) => g,
        Ok(None) => return not_found("Conversation not found", path),
        Err(ApiErr(e)) => return err_response(&e, path),
    };
    state.publish(json!({
        "type": "inbox.typing", "tenantId": ctx.tenant_id,
        "conversationId": id, "channel": guard.1, "actor": "admin",
        "typing": typing,
    }));
    Json(json!({
        "ok": true, "typing": typing,
        "providerDelivered": guard.1 == "WEBSITE",
        "userId": user_id,
    }))
    .into_response()
}

/// POST /api/inbox/conversations/:id/handover
pub async fn handover(
    State(state): State<Arc<InboxState>>,
    Extension(ctx): Extension<Arc<TenantContext>>,
    actor: Option<Extension<InboxActor>>,
    Path(id): Path<String>,
    Json(dto): Json<HandoverDto>,
) -> Response {
    let path = "/api/inbox/conversations/handover";
    let errors = dto.validate();
    if !errors.is_empty() {
        return validation(errors, path);
    }
    let user_id = actor.and_then(|Extension(a)| a.user_id);
    let tid = match tenant_uuid(&ctx) {
        Ok(t) => t,
        Err(e) => return err_response(&e, path),
    };
    let tenant_id = tid.to_string();
    let roles = match assignee_roles(&tenant_id, dto.assigned_to_user_id.as_ref()).await {
        Ok(r) => r,
        Err(e) => return err_response(&e, path),
    };
    let provider_available = state.provider_available;
    let assigned_owned = dto.assigned_to_user_id.clone();
    let action_owned = dto.action.clone();
    let target_owned = dto.target_app_id.clone();
    let id_in = id.clone();
    let result = with_tenant(&state.db, tid, TxOptions::default(), |conn| {
        Box::pin(async move {
            let assigned = assigned_owned.as_ref().map(|a| a.as_deref());
            let id = &id_in;
            let Some(guard) = repo::conversation_guard(conn, &tenant_id, id).await? else {
                return Err(ApiErr(HttpError::not_found("Conversation not found")));
            };
            let channel = Channel::parse(&guard.1).map_err(|_| ApiErr(HttpError::internal()))?;
            let (wants_provider, wants_assign) = validate_handover(
                channel,
                action_owned.is_some(),
                target_owned.is_some(),
                assigned.is_some(),
                provider_available,
            )
            .map_err(ApiErr::from)?;
            // Canonical profile id for the write AND the response:
            // the client may send the central id, and echoing it
            // back splits picker/Mine/report identity.
            let canonical_assigned: Option<Option<String>> = match assigned {
                Some(Some(uid)) => Some(Some(
                    repo::resolve_assignee_id(conn, &tenant_id, uid)
                        .await?
                        .ok_or_else(|| ApiErr(HttpError::not_found("Assignee not found")))?,
                )),
                Some(None) => Some(None),
                None => None,
            };
            if wants_assign {
                if let (Some(Some(uid)), Some(roles)) = (assigned, &roles)
                    && !repo::assignee_is_staff(conn, &tenant_id, uid, roles).await?
                {
                    return Err(ApiErr(HttpError::not_found("Assignee not found")));
                }
                repo_write::update_conversation(
                    conn,
                    &tenant_id,
                    id,
                    canonical_assigned.as_ref().map(|a| a.as_deref()),
                    None,
                    false,
                    user_id.as_deref(),
                )
                .await?;
                repo_write::record_conversation_event(
                    conn,
                    &tenant_id,
                    id,
                    "handover",
                    user_id.as_deref(),
                )
                .await?;
                let _ = repo_write::audit(
                    conn,
                    &tenant_id,
                    "inbox.conversation.handover",
                    Some(&guard.1),
                    Some(id),
                    user_id.as_deref(),
                )
                .await;
            }
            Ok::<_, ApiErr>((guard.1, wants_provider, canonical_assigned))
        })
    })
    .await;
    let (channel, wants_provider, canonical_assigned) = match result {
        Ok(v) => v,
        Err(ApiErr(e)) => return err_response(&e, path),
    };
    state.publish(json!({
        "type": "inbox.updated", "tenantId": ctx.tenant_id,
        "conversationId": id, "channel": channel,
    }));
    Json(json!({
        "ok": true, "action": dto.action,
        "assignedToUserId": canonical_assigned.flatten(),
        "providerDelivered": wants_provider && state.provider_available,
    }))
    .into_response()
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]
mod provider_reaction_tests {
    use super::*;

    #[test]
    fn messenger_reaction_is_sender_action_with_nested_payload() {
        // Regression root: staff reactions were recorded locally
        // only — no Graph call at all, so the recipient never
        // saw them while the staff UI did.
        let (path, body) =
            provider_reaction_request("MESSENGER", "page-1", "psid-1", "mid.1", "❤️")
                .expect("messenger reaction");
        assert_eq!(path, "page-1/messages");
        assert_eq!(
            body,
            json!({
                "recipient": {"id": "psid-1"},
                "sender_action": "react",
                "payload": {"message_id": "mid.1", "reaction": "❤️"},
            })
        );
        // Sender actions travel alone: no message/messaging_type.
        assert!(body.get("message").is_none());
        assert!(body.get("messaging_type").is_none());
    }

    #[test]
    fn instagram_unreact_sends_message_id_only() {
        let (path, body) = provider_reaction_request("INSTAGRAM", "ig-1", "igsid-1", "mid.2", "")
            .expect("instagram unreact");
        assert_eq!(path, "ig-1/messages");
        assert_eq!(body["sender_action"], "unreact");
        assert_eq!(body["payload"], json!({"message_id": "mid.2"}));
        assert_eq!(body["recipient"], json!({"id": "igsid-1"}));
    }

    #[test]
    fn whatsapp_reaction_shape_and_local_only_channels() {
        let (path, body) =
            provider_reaction_request("WHATSAPP", "phone-1", "8801000000000", "wamid.1", "👍")
                .expect("whatsapp reaction");
        assert_eq!(path, "phone-1/messages");
        assert_eq!(body["type"], "reaction");
        assert_eq!(
            body["reaction"],
            json!({"message_id": "wamid.1", "emoji": "👍"})
        );
        // No evidenced provider reaction API: never fake a send.
        assert!(provider_reaction_request("TIKTOK", "a", "b", "c", "👍").is_none());
        assert!(provider_reaction_request("WEBSITE", "a", "b", "c", "👍").is_none());
    }
}
