//! Conversation/message write handlers (split from handlers_ops.rs).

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
    ApiErr, InboxState, conversation_view, enrich_messages, err_response, realtime_message,
    tenant_uuid,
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

/// PATCH /api/inbox/conversations/:id
pub async fn update_conversation(
    State(state): State<Arc<InboxState>>,
    Extension(ctx): Extension<Arc<TenantContext>>,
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
    let assigned_owned = dto.assigned_to_user_id.clone();
    let status_owned = dto.status.clone();
    let mark_read = dto.mark_read;
    let id_in = id.clone();
    let result = with_tenant(&state.db, tid, TxOptions::default(), |conn| {
        Box::pin(async move {
            let assigned = assigned_owned.as_ref().map(|a| a.as_deref());
            let id = &id_in;
            let Some(guard) = repo::conversation_guard(conn, &tenant_id, id).await? else {
                return Err(ApiErr(HttpError::not_found("Conversation not found")));
            };
            repo_write::update_conversation(
                conn,
                &tenant_id,
                id,
                assigned,
                status_owned.as_deref(),
                mark_read == Some(true),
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
    let requested = ids.len();
    let assigned_owned = dto.assigned_to_user_id.clone();
    let status_owned = dto.status.clone();
    let action = action.to_string();
    let result = with_tenant(&state.db, tid, TxOptions::default(), |conn| {
        Box::pin(async move {
            let assigned = assigned_owned.as_ref().map(|a| a.as_deref());
            let action = action.as_str();
            if action == "assign"
                && let Some(Some(uid)) = assigned
                && !repo::active_user_exists(conn, &tenant_id, uid).await?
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
    let (id_in, message_in, user_in) = (id.clone(), message_id.clone(), user_id.clone());
    let result = with_tenant(&state.db, tid, TxOptions::default(), |conn| {
        Box::pin(async move {
            let (id, message_id, user_id) = (&id_in, &message_in, &user_in);
            let Some(guard) = repo::conversation_guard(conn, &tenant_id, id).await? else {
                return Err(ApiErr(HttpError::not_found("Conversation not found")));
            };
            let Some(message) = repo_list::message_by_id(conn, &tenant_id, id, message_id).await?
            else {
                return Err(ApiErr(HttpError::not_found("Message not found")));
            };
            let emoji = validate_reaction(
                user_id.as_deref(),
                dto.emoji.as_deref().unwrap_or(""),
                !message["deletedAt"].is_null(),
            )
            .map_err(ApiErr::from)?;
            let uid = user_id.clone().unwrap_or_default();
            repo_write::record_reaction(conn, &tenant_id, message_id, &uid, &emoji).await?;
            let reactions =
                repo::reactions_for(conn, &tenant_id, std::slice::from_ref(message_id)).await?;
            let reactions: Vec<Value> = reactions
                .into_iter()
                .map(|mut r| {
                    if let Some(obj) = r.as_object_mut() {
                        obj.remove("messageId");
                    }
                    r
                })
                .collect();
            Ok::<_, ApiErr>((guard.1, message, emoji, reactions))
        })
    })
    .await;
    let (channel, message, emoji, reactions) = match result {
        Ok(v) => v,
        Err(ApiErr(e)) => return err_response(&e, path),
    };
    // Provider reaction seam absent: local-only, honest flag.
    let provider_delivered = channel == "WEBSITE" || message["direction"] == "INTERNAL_NOTE";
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
            if wants_assign {
                if let Some(Some(uid)) = assigned
                    && !repo::active_user_exists(conn, &tenant_id, uid).await?
                {
                    return Err(ApiErr(HttpError::not_found("Assignee not found")));
                }
                repo_write::update_conversation(conn, &tenant_id, id, assigned, None, false)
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
            Ok::<_, ApiErr>((guard.1, wants_provider, wants_assign))
        })
    })
    .await;
    let (channel, wants_provider, _wants_assign) = match result {
        Ok(v) => v,
        Err(ApiErr(e)) => return err_response(&e, path),
    };
    state.publish(json!({
        "type": "inbox.updated", "tenantId": ctx.tenant_id,
        "conversationId": id, "channel": channel,
    }));
    Json(json!({
        "ok": true, "action": dto.action,
        "assignedToUserId": dto.assigned_to_user_id.clone().flatten(),
        "providerDelivered": wants_provider && state.provider_available,
    }))
    .into_response()
}
