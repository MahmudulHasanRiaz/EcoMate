//! Staff message send handler (split from handlers_write.rs).

use std::sync::Arc;

use axum::Json;
use axum::extract::{Extension, Path, State};
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use ecomate_core::error::HttpError;
use ecomate_db::{TxOptions, with_tenant};
use ecomate_domain::inbox::{
    Channel, Direction, content_metadata, initial_message_status, rich_preview,
    validate_post_content,
};
use serde_json::json;

use super::chat_upload;
use super::dto::{InboxActor, PostMessageDto};
use super::handlers::{
    ApiErr, InboxState, enrich_messages, entitled_channel_values, err_response, realtime_message,
    tenant_uuid,
};

fn validation(errors: Vec<String>, path: &str) -> Response {
    err_response(&HttpError::validation(errors), path)
}
use super::repo;
use super::repo_list;
use super::repo_write;
use crate::tenant_middleware::TenantContext;

/// POST /api/inbox/conversations/:id/messages
pub async fn post_message(
    State(state): State<Arc<InboxState>>,
    Extension(ctx): Extension<Arc<TenantContext>>,
    actor: Option<Extension<InboxActor>>,
    Path(id): Path<String>,
    Json(dto): Json<PostMessageDto>,
) -> Response {
    let path = "/api/inbox/conversations/messages";
    let errors = dto.validate();
    if !errors.is_empty() {
        return validation(errors, path);
    }
    let direction = if dto.direction.as_deref() == Some("INTERNAL_NOTE") {
        Direction::InternalNote
    } else {
        Direction::Outbound
    };
    // Catalog snapshot is resolved inside the send transaction
    // below and stored as metadata.catalog (Node parity).
    let has_catalog = dto
        .catalog_product_ids
        .as_ref()
        .is_some_and(|ids| !ids.is_empty());
    let content = match validate_post_content(
        direction,
        dto.body.as_deref(),
        dto.attachment.as_ref(),
        dto.quick_replies.as_ref(),
        dto.template.as_ref(),
        has_catalog,
    ) {
        Ok(c) => c,
        Err(e) => return err_response(&HttpError::new(e.status, e.message), path),
    };
    let user_id = actor.and_then(|Extension(a)| a.user_id);
    let client_message_id = dto
        .client_message_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string);
    let tid = match tenant_uuid(&ctx) {
        Ok(t) => t,
        Err(e) => return err_response(&e, path),
    };
    let tenant_id = tid.to_string();
    let preview = rich_preview(
        &content.body,
        content.attachment.as_ref(),
        dto.catalog_product_ids.as_ref().map(|v| v.len()),
        content.template.as_ref(),
    );
    // FAILED voice retry: re-normalize the stored bytes Meta
    // already refused BEFORE requeueing (outside the send tx;
    // ffmpeg + storage must not hold the advisory lock).
    let replacement_attachment = match &client_message_id {
        Some(cmid) => {
            match chat_upload::renormalize_failed_voice(&state.db, tid, &id, cmid).await {
                Ok(v) => v,
                Err(e) => return err_response(&e, path),
            }
        }
        None => None,
    };
    let catalog_ids = dto.catalog_product_ids.clone();
    let id_in = id.clone();
    let entitled = entitled_channel_values(&ctx);
    let outbound = direction == Direction::Outbound;
    let result = with_tenant(&state.db, tid, TxOptions::default(), |conn| {
        Box::pin(async move {
            let id = &id_in;
            let Some(guard) = repo::conversation_guard(conn, &tenant_id, id).await? else {
                return Err(ApiErr(HttpError::not_found("Conversation not found")));
            };
            let channel = Channel::parse(&guard.1).map_err(|_| ApiErr(HttpError::internal()))?;
            if outbound && !entitled.iter().any(|c| c == channel.as_str()) {
                return Err(ApiErr(HttpError::forbidden(
                    "Feature is not included in your plan",
                )));
            }
            // Idempotent resend by clientMessageId (Node heal path:
            // QUEUED outbound re-enqueues after commit). Lock
            // first: socket + HTTP race with the same key and
            // must not both insert (duplicate voice bubbles).
            if let Some(cmid) = &client_message_id {
                repo_list::lock_client_message(conn, &tenant_id, id, cmid).await?;
            }
            if let Some(cmid) = &client_message_id
                && let Some(existing) =
                    repo_list::message_by_client_id(conn, &tenant_id, id, cmid).await?
            {
                // FAILED = tap-to-retry: reset to QUEUED and
                // re-enqueue a real attempt (old code returned
                // the FAILED row, retry could never deliver).
                let retry_failed =
                    existing["direction"] == "OUTBOUND" && existing["status"] == "FAILED";
                let reenqueue = existing["direction"] == "OUTBOUND"
                    && (retry_failed
                        || (existing["status"] == "QUEUED"
                            && repo_list::queued_reenqueue_due(&existing)));
                if reenqueue && channel != Channel::Website {
                    let connected = match &guard.2 {
                        Some(cid) => repo_list::connection_row(conn, &tenant_id, cid)
                            .await?
                            .is_some_and(|(_, _, s)| s == "CONNECTED"),
                        None => false,
                    };
                    if !connected {
                        return Err(ApiErr(HttpError::conflict(
                            ecomate_domain::inbox::disconnected_reply_message(channel),
                        )));
                    }
                }
                let existing = if reenqueue && !retry_failed {
                    // Due QUEUED heal: new queueing generation
                    // (see restamp_queued).
                    repo_list::restamp_queued(
                        conn,
                        &tenant_id,
                        id,
                        existing["id"].as_str().unwrap_or_default(),
                    )
                    .await?
                    .unwrap_or(existing)
                } else if retry_failed {
                    repo_list::requeue_failed_message(
                        conn,
                        &tenant_id,
                        id,
                        existing["id"].as_str().unwrap_or_default(),
                        replacement_attachment.as_ref(),
                    )
                    .await?
                    .unwrap_or(existing)
                } else {
                    existing
                };
                let enriched = enrich_messages(conn, &tenant_id, vec![existing], None).await?;
                return Ok::<_, ApiErr>((channel, enriched[0].clone(), reenqueue));
            }
            let connected = match &guard.2 {
                Some(cid) => repo_list::connection_row(conn, &tenant_id, cid)
                    .await?
                    .is_some_and(|(_, _, s)| s == "CONNECTED"),
                None => false,
            };
            let website_ok = if channel == Channel::Website {
                repo_list::website_enabled(conn, &tenant_id).await?
            } else {
                false
            };
            let status = initial_message_status(
                direction,
                channel,
                connected,
                website_ok,
                content.template.is_some(),
            )
            .map_err(ApiErr::from)?;
            let quote = match dto.reply_to_message_id.as_deref() {
                Some(reply_to) => {
                    repo_write::resolve_quote(
                        conn,
                        &tenant_id,
                        id,
                        reply_to,
                        direction == Direction::Outbound,
                    )
                    .await?
                }
                None => None,
            };
            let catalog = match &catalog_ids {
                Some(ids) if !ids.is_empty() => Some(
                    repo::resolve_catalog_snapshot(conn, &tenant_id, ids)
                        .await
                        .map_err(ApiErr)?,
                ),
                _ => None,
            };
            let metadata = content_metadata(
                client_message_id.as_deref(),
                content.attachment.as_ref(),
                catalog.as_ref(),
                content.quick_replies.as_deref(),
                content.template.as_ref(),
                None,
            );
            let message = repo_write::insert_message(
                conn,
                &tenant_id,
                id,
                direction.as_str(),
                &content.body,
                user_id.as_deref(),
                status.as_str(),
                dto.reply_to_message_id.as_deref(),
                quote.as_ref(),
                metadata.as_ref(),
                &preview,
            )
            .await?;
            let enriched = enrich_messages(conn, &tenant_id, vec![message], None).await?;
            let enqueue = direction == Direction::Outbound
                && status == ecomate_domain::inbox::MessageStatus::Queued;
            Ok((channel, enriched[0].clone(), enqueue))
        })
    })
    .await;
    let (channel, message, enqueue) = match result {
        Ok(v) => v,
        Err(ApiErr(e)) => return err_response(&e, path),
    };
    if enqueue && let (Some(enqueue_fn), Some(mid)) = (&state.enqueue_send, message["id"].as_str())
    {
        enqueue_fn(
            ctx.tenant_id.clone(),
            mid.to_string(),
            repo_list::queued_generation(&message),
        );
    }
    let wire = realtime_message(&message);
    state.publish(json!({
        "type": "inbox.message", "tenantId": ctx.tenant_id,
        "conversationId": id, "channel": channel.as_str(), "message": wire,
    }));
    state.publish(json!({
        "type": "inbox.updated", "tenantId": ctx.tenant_id,
        "conversationId": id, "channel": channel.as_str(),
    }));
    (StatusCode::CREATED, Json(wire)).into_response()
}
