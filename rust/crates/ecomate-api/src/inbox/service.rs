//! Inbox service layer for non-HTTP callers (wave 5 lane B): the
//! realtime gateway seams (assert / staff-name / send / mark-read
//! / resume) wired to the same repo + domain rules as the HTTP
//! handlers, so socket and HTTP sends share one code path shape.
//! Publish/enqueue go through the same seams as [`InboxState`];
//! publish is set after the socket layer exists (bin wiring).

use std::sync::{Arc, Mutex};

use ecomate_core::error::HttpError;
use ecomate_db::{AccessMode, DbPool, TxOptions, with_tenant};
use ecomate_domain::inbox::{
    Channel, Direction, MessageStatus, content_metadata, initial_message_status, rich_preview,
    validate_post_content,
};
use serde_json::{Value, json};
use uuid::Uuid;

use super::chat_upload;
use super::handlers::{ApiErr, EnqueueFn, PublishFn, enrich_messages, realtime_message};
use super::{repo, repo_list, repo_write};

/// Socket `message:send` input (gateway-validated, Node parity).
#[derive(Debug, Clone)]
pub struct SocketSend {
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

/// Resume replay output: realtimeMessage rows + next cursor.
#[derive(Debug, Clone)]
pub struct ResumePage {
    /// Messages oldest first (wire shape).
    pub messages: Vec<Value>,
    /// Cursor for the next page, if more remain.
    pub next_cursor: Option<String>,
}

/// Shared inbox service (DB + publish/enqueue seams).
#[derive(Clone)]
pub struct InboxService {
    db: Arc<DbPool>,
    publish: Arc<Mutex<Option<PublishFn>>>,
    enqueue_send: Option<EnqueueFn>,
}

fn err_text(e: &HttpError) -> String {
    match &e.message {
        Value::String(s) => s.clone(),
        other => other.to_string(),
    }
}

fn tenant_uuid(tenant_id: &str) -> Result<Uuid, String> {
    Uuid::parse_str(tenant_id).map_err(|_| "invalid tenant".to_string())
}

impl InboxService {
    /// Service over the tenant pool; enqueue absent = QUEUED rows
    /// wait for the stuck-send sweep (never fake-sent).
    pub fn new(db: Arc<DbPool>, enqueue_send: Option<EnqueueFn>) -> Self {
        Self {
            db,
            publish: Arc::new(Mutex::new(None)),
            enqueue_send,
        }
    }

    /// Wire the realtime publish seam once the socket layer (and
    /// its `SocketIo` handle) exists.
    pub fn set_publish(&self, publish: PublishFn) {
        if let Ok(mut slot) = self.publish.lock() {
            *slot = Some(publish);
        }
    }

    fn publish(&self, event: Value) {
        let publish = self.publish.lock().ok().and_then(|slot| slot.clone());
        if let Some(publish) = publish {
            publish(event);
        }
    }

    /// Join gate: conversation exists in this tenant.
    pub async fn assert_conversation(
        &self,
        tenant_id: &str,
        conversation_id: &str,
    ) -> Result<(), String> {
        let tid = tenant_uuid(tenant_id)?;
        let tenant = tid.to_string();
        let conv = conversation_id.to_owned();
        let opts = TxOptions {
            access_mode: AccessMode::ReadOnly,
            ..TxOptions::default()
        };
        let found = with_tenant(&self.db, tid, opts, |conn| {
            Box::pin(async move {
                repo::conversation_guard(conn, &tenant, &conv)
                    .await
                    .map(|row| row.is_some())
                    .map_err(ApiErr::from)
            })
        })
        .await
        .map_err(|ApiErr(e)| err_text(&e))?;
        if found {
            Ok(())
        } else {
            Err("Conversation not found".to_string())
        }
    }

    /// Staff display name for presence/viewer payloads; empty
    /// string when unknown (gateway fallback parity).
    pub async fn staff_name(&self, tenant_id: &str, user_id: &str) -> String {
        let Ok(tid) = tenant_uuid(tenant_id) else {
            return String::new();
        };
        let tenant = tid.to_string();
        let ids = vec![user_id.to_owned()];
        let opts = TxOptions {
            access_mode: AccessMode::ReadOnly,
            ..TxOptions::default()
        };
        let names = with_tenant(&self.db, tid, opts, |conn| {
            Box::pin(async move {
                repo::staff_names(conn, &tenant, &ids)
                    .await
                    .map_err(ApiErr::from)
            })
        })
        .await;
        match names {
            Ok(rows) => rows
                .first()
                .map(|(_, first, last)| format!("{first} {last}").trim().to_string())
                .unwrap_or_default(),
            Err(_) => String::new(),
        }
    }

    /// Persist + dispatch a socket-sent message; returns the
    /// realtimeMessage wire shape. Admin legs mirror HTTP
    /// postMessage (note RECORDED / website SENT / external
    /// QUEUED + enqueue); visitor leg is INBOUND website chat
    /// (status SENT, unread increments — Node status literal
    /// unverified, see INBOX-COVERAGE.md).
    pub async fn send_socket(&self, input: SocketSend) -> Result<Value, String> {
        let tid = tenant_uuid(&input.tenant_id)?;
        let tenant_id = tid.to_string();
        let visitor = input.actor == "visitor";
        let direction = if visitor {
            Direction::Inbound
        } else if input.direction == "INTERNAL_NOTE" {
            Direction::InternalNote
        } else {
            Direction::Outbound
        };
        let has_catalog = !visitor
            && input
                .catalog_product_ids
                .as_ref()
                .is_some_and(|ids| !ids.is_empty());
        let content = validate_post_content(
            direction,
            Some(&input.body),
            input.attachment.as_ref(),
            None,
            None,
            has_catalog,
        )
        .map_err(|e| e.message)?;
        let client_message_id = input
            .client_message_id
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string);
        // FAILED voice retry over socket: same re-normalize
        // heal as HTTP, before the send transaction.
        let replacement_attachment = match &client_message_id {
            Some(cmid) => {
                chat_upload::renormalize_failed_voice(&self.db, tid, &input.conversation_id, cmid)
                    .await
                    .map_err(|e| err_text(&e))?
            }
            None => None,
        };
        let preview = rich_preview(
            &content.body,
            content.attachment.as_ref(),
            input.catalog_product_ids.as_ref().map(Vec::len),
            None,
        );
        let metadata = content_metadata(
            client_message_id.as_deref(),
            content.attachment.as_ref(),
            None,
            None,
            None,
            None,
        );
        let conv = input.conversation_id.clone();
        let user_id = if visitor { None } else { input.user_id.clone() };
        let reply_to = input.reply_to_message_id.clone();
        let body = content.body.clone();
        let result = with_tenant(&self.db, tid, TxOptions::default(), |conn| {
            Box::pin(async move {
                let Some(guard) = repo::conversation_guard(conn, &tenant_id, &conv).await? else {
                    return Err(ApiErr(HttpError::not_found("Conversation not found")));
                };
                let channel =
                    Channel::parse(&guard.1).map_err(|_| ApiErr(HttpError::internal()))?;
                // Same idempotency lock + FAILED-retry reset as
                // the HTTP send path (socket + HTTP race one key).
                if let Some(cmid) = &client_message_id {
                    repo_list::lock_client_message(conn, &tenant_id, &conv, cmid).await?;
                }
                if let Some(cmid) = &client_message_id
                    && let Some(existing) =
                        repo_list::message_by_client_id(conn, &tenant_id, &conv, cmid).await?
                {
                    let retry_failed =
                        existing["direction"] == "OUTBOUND" && existing["status"] == "FAILED";
                    let reenqueue = existing["direction"] == "OUTBOUND"
                        && (retry_failed
                            || (existing["status"] == "QUEUED"
                                && repo_list::queued_reenqueue_due(&existing)));
                    let existing = if reenqueue && !retry_failed {
                        // Due QUEUED heal: new queueing
                        // generation (see restamp_queued).
                        repo_list::restamp_queued(
                            conn,
                            &tenant_id,
                            &conv,
                            existing["id"].as_str().unwrap_or_default(),
                        )
                        .await?
                        .unwrap_or(existing)
                    } else if retry_failed {
                        repo_list::requeue_failed_message(
                            conn,
                            &tenant_id,
                            &conv,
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
                let status = if visitor {
                    MessageStatus::Sent
                } else {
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
                    initial_message_status(direction, channel, connected, website_ok, false)
                        .map_err(ApiErr::from)?
                };
                let quote = match reply_to.as_deref() {
                    Some(reply) => {
                        repo_write::resolve_quote(
                            conn,
                            &tenant_id,
                            &conv,
                            reply,
                            direction == Direction::Outbound,
                        )
                        .await?
                    }
                    None => None,
                };
                let message = repo_write::insert_message(
                    conn,
                    &tenant_id,
                    &conv,
                    direction.as_str(),
                    &body,
                    user_id.as_deref(),
                    status.as_str(),
                    reply_to.as_deref(),
                    quote.as_ref(),
                    metadata.as_ref(),
                    &preview,
                )
                .await?;
                let enriched = enrich_messages(conn, &tenant_id, vec![message], None).await?;
                let enqueue = direction == Direction::Outbound && status == MessageStatus::Queued;
                Ok((channel, enriched[0].clone(), enqueue))
            })
        })
        .await
        .map_err(|ApiErr(e)| err_text(&e))?;
        let (channel, message, enqueue) = result;
        if enqueue
            && let (Some(enqueue_fn), Some(mid)) = (&self.enqueue_send, message["id"].as_str())
        {
            enqueue_fn(
                input.tenant_id.clone(),
                mid.to_string(),
                repo_list::queued_generation(&message),
            );
        }
        let wire = realtime_message(&message);
        self.publish(json!({
            "type": "inbox.message", "tenantId": input.tenant_id,
            "conversationId": input.conversation_id,
            "channel": channel.as_str(), "message": wire.clone(),
        }));
        self.publish(json!({
            "type": "inbox.updated", "tenantId": input.tenant_id,
            "conversationId": input.conversation_id,
            "channel": channel.as_str(),
        }));
        Ok(wire)
    }

    /// Mark read: admin clears unread + staffReadThroughAt;
    /// visitor stamps customerReadThroughAt.
    pub async fn mark_read(
        &self,
        tenant_id: &str,
        actor: &str,
        conversation_id: &str,
    ) -> Result<(), String> {
        let tid = tenant_uuid(tenant_id)?;
        let tenant = tid.to_string();
        let conv = conversation_id.to_owned();
        let visitor = actor == "visitor";
        let updated = with_tenant(&self.db, tid, TxOptions::default(), |conn| {
            Box::pin(async move {
                if visitor {
                    repo_write::mark_customer_read(conn, &tenant, &conv)
                        .await
                        .map_err(ApiErr::from)
                } else {
                    repo_write::update_conversation(conn, &tenant, &conv, None, None, true, None)
                        .await
                        .map_err(ApiErr::from)
                }
            })
        })
        .await
        .map_err(|ApiErr(e)| err_text(&e))?;
        if updated == 0 {
            return Err("Conversation not found".to_string());
        }
        Ok(())
    }

    /// Durable resume replay: messages after cursor, oldest first,
    /// limit+1 probe for nextCursor (Node messagesAfter).
    pub async fn resume(
        &self,
        tenant_id: &str,
        conversation_id: Option<&str>,
        cursor: Option<&str>,
        public_only: bool,
        limit: u32,
    ) -> Result<ResumePage, String> {
        let Some(conv) = conversation_id.filter(|c| !c.is_empty()) else {
            return Ok(ResumePage {
                messages: Vec::new(),
                next_cursor: None,
            });
        };
        let tid = tenant_uuid(tenant_id)?;
        let tenant = tid.to_string();
        let conv = conv.to_owned();
        let cursor = cursor.map(str::to_owned);
        let limit = i64::from(limit.clamp(1, 100));
        let opts = TxOptions {
            access_mode: AccessMode::ReadOnly,
            ..TxOptions::default()
        };
        let rows = with_tenant(&self.db, tid, opts, |conn| {
            Box::pin(async move {
                let conversation = repo::conversation_by_id(conn, &tenant, &conv).await?;
                let customer = conversation
                    .as_ref()
                    .and_then(|c| c["customerName"].as_str().map(str::to_string));
                let rows = repo_list::messages_after(
                    conn,
                    &tenant,
                    &conv,
                    cursor.as_deref(),
                    public_only,
                    limit + 1,
                )
                .await?;
                enrich_messages(conn, &tenant, rows, customer.as_deref()).await
            })
        })
        .await
        .map_err(|ApiErr(e)| err_text(&e))?;
        let has_more = rows.len() as i64 > limit;
        let page: Vec<Value> = rows.into_iter().take(limit as usize).collect();
        let next_cursor = if has_more {
            page.last()
                .and_then(|m| m["id"].as_str().map(str::to_string))
        } else {
            None
        };
        Ok(ResumePage {
            messages: page.iter().map(realtime_message).collect(),
            next_cursor,
        })
    }
}
