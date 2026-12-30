//! Wave28 inbox-send body: load QUEUED outbound message +
//! conversation + connection, decrypt channel token, provider
//! send (Meta Graph Messenger/Instagram, WhatsApp Cloud),
//! settle SENT + externalMessageId guarded on QUEUED.
//! TikTok send API shape not in evidence: Unrecoverable named,
//! never fake. Token column name conflict in api tree
//! (accessTokenEnc vs accessToken): row_to_json + read either.
//!
//! Settle publish (send-latency lane): SENT/FAILED used to land in
//! the DB only, so the sender's clock tick cleared on the client's
//! 5s refetch poll (avg +2.5s after the provider had accepted).
//! The worker now publishes a thin `inbox.message-updated` patch
//! on the Redis inbox-event channel; tenant-api replicas fan it
//! out to their sockets. Publish failure never fails the send —
//! the poll remains the heal path.
//!
//! Concurrency claim: the queue runs 10 jobs in parallel, so a
//! per-conversation Redis lock serialises same-thread provider
//! calls (order preserved, duplicate jobs from the socket+HTTP
//! race reload after acquiring and settle-skip). Redis absent =
//! proceed unlocked (jobs arrive via Redis, so this only happens
//! when the cache handle was never wired).

use std::sync::Arc;
use std::time::Duration;

use ecomate_cache::{Cache, INBOX_EVENT_CHANNEL};
use ecomate_db::DbPool;
use ecomate_integrations::seams::AppCipher;
use serde_json::{Value, json};
use uuid::Uuid;

use super::bodies_common::{TenantSweep, db_retry, sweep_each, tenant_tx, tenant_uuid};
use super::processors::{BoxFuture, ProcessError};
use super::processors_more::InboxSender;

pub struct DbInboxSender {
    pub db: Arc<DbPool>,
    pub cipher: Option<AppCipher>,
    pub client: reqwest::Client,
    /// Public base for absolutizing relative attachment URLs.
    pub public_base: String,
    /// Tenant enumeration for the stuck-QUEUED sweep heal.
    pub sweep: TenantSweep,
    /// Redis handle for the settle publish + per-conversation send
    /// lock. None = settle stays DB-only (client poll heals) and
    /// sends run unlocked.
    pub events: Option<Cache>,
}

/// Thin settle patch clients merge by messageId (web + app both
/// honour top-level status/lastError; no body, so nothing to wipe
/// reactions/attachments with).
fn settle_event(
    tenant_id: &str,
    conversation_id: &str,
    channel: Option<&str>,
    message_id: &str,
    status: &str,
    external_message_id: Option<&str>,
    last_error: Option<&str>,
) -> Value {
    json!({
        "type": "inbox.message-updated",
        "tenantId": tenant_id,
        "conversationId": conversation_id,
        "channel": channel,
        "messageId": message_id,
        "status": status,
        "externalMessageId": external_message_id,
        "lastError": last_error,
    })
}

struct Loaded {
    message: Value,
    conversation: Value,
    connection: Value,
}

impl DbInboxSender {
    async fn load(&self, tenant: Uuid, message_id: &str) -> Result<Option<Loaded>, ProcessError> {
        let mid = message_id.to_string();
        tenant_tx(&self.db, tenant, |conn| {
            Box::pin(async move {
                let row: Option<(Value, Value, Value)> = sqlx::query_as(
                    r#"SELECT row_to_json(m), row_to_json(c), row_to_json(conn)
                       FROM "InboxMessage" m
                       JOIN "InboxConversation" c
                         ON c.tenant_id = $1::uuid AND c.id = m."conversationId"
                       LEFT JOIN "InboxChannelConnection" conn
                         ON conn.tenant_id = $1::uuid AND conn.id = c."connectionId"
                       WHERE m.tenant_id = $1::uuid AND m.id = $2 LIMIT 1"#,
                )
                .bind(tenant)
                .bind(&mid)
                .fetch_optional(&mut *conn)
                .await
                .map_err(db_retry)?;
                Ok(row.map(|(message, conversation, connection)| Loaded {
                    message,
                    conversation,
                    connection,
                }))
            })
        })
        .await
    }

    fn token(&self, connection: &Value) -> Result<String, ProcessError> {
        let enc = connection
            .get("accessTokenEnc")
            .or_else(|| connection.get("accessToken"))
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
            .ok_or_else(|| ProcessError::Unrecoverable("inbox_channel_token_missing".into()))?;
        // Plaintext-looking token (legacy column) passes through;
        // enc:v1:/iv:tag:cipher shapes go through AppCipher.
        if enc.starts_with("enc:") || enc.matches(':').count() == 2 {
            let cipher = self.cipher.as_ref().ok_or_else(|| {
                ProcessError::Retryable("inbox_cipher_not_wired: APP_ENCRYPTION_KEY absent".into())
            })?;
            let plain = cipher
                .decrypt(enc)
                .map_err(|_| ProcessError::Unrecoverable("inbox_token_decrypt_failed".into()))?;
            // Token may be JSON {"accessToken":...} (marketing shape).
            if let Ok(v) = serde_json::from_str::<Value>(&plain)
                && let Some(t) = v.get("accessToken").and_then(Value::as_str)
            {
                return Ok(t.to_string());
            }
            Ok(plain)
        } else {
            Ok(enc.to_string())
        }
    }

    /// Provider attachment URL must be absolute http(s): Meta /
    /// WhatsApp fetch it server-side. A relative `/api/files?...`
    /// URL with no public base configured is a named terminal
    /// failure, never a provider call Meta refuses opaquely
    /// (the voice-send root: QUEUED forever, no reason shown).
    fn absolutize(&self, url: &str) -> Result<String, ProcessError> {
        if url.starts_with("http://") || url.starts_with("https://") {
            return Ok(url.to_string());
        }
        if self.public_base.is_empty() {
            return Err(ProcessError::Unrecoverable(
                "inbox_attachment_url_not_public: PUBLIC_API_BASE_URL/MEDIA_PUBLIC_BASE_URL unset on worker"
                    .into(),
            ));
        }
        Ok(format!(
            "{}/{}",
            self.public_base.trim_end_matches('/'),
            url.trim_start_matches('/')
        ))
    }

    /// Fire the settle patch at tenant-api replicas. Best-effort:
    /// a publish failure is logged, never propagated — the DB row
    /// is truth and the client poll heals a missed patch.
    async fn publish_settled(&self, event: Value) {
        let Some(cache) = &self.events else {
            return;
        };
        if let Err(error) = cache.publish(INBOX_EVENT_CHANNEL, &event.to_string()).await {
            tracing::warn!(%error, "inbox settle publish failed; client poll will heal");
        }
    }

    /// Acquire the per-conversation send lock, waiting for an
    /// in-flight same-thread send to settle first (provider calls
    /// are capped at 15s, lock TTL 30s, wait cap 35s). Returns the
    /// lock token to release, or None when Redis is unwired/down
    /// (proceed unlocked rather than stall the send).
    async fn acquire_conversation_lock(
        &self,
        tenant_id: &str,
        conversation_id: &str,
    ) -> Option<(String, String)> {
        let cache = self.events.as_ref()?;
        let key = format!("ecomate:inbox-send:lock:{tenant_id}:{conversation_id}");
        let token = Uuid::new_v4().to_string();
        let deadline = tokio::time::Instant::now() + Duration::from_secs(35);
        loop {
            match cache.try_lock(&key, &token, Duration::from_secs(30)).await {
                Ok(true) => return Some((key, token)),
                Ok(false) => {
                    if tokio::time::Instant::now() >= deadline {
                        tracing::warn!(
                            tenant = %tenant_id,
                            conversation = %conversation_id,
                            "inbox send lock wait exceeded; proceeding unlocked"
                        );
                        return None;
                    }
                    tokio::time::sleep(Duration::from_millis(200)).await;
                }
                Err(error) => {
                    tracing::warn!(%error, "inbox send lock unavailable; proceeding unlocked");
                    return None;
                }
            }
        }
    }

    async fn release_conversation_lock(&self, lock: Option<(String, String)>) {
        if let (Some(cache), Some((key, token))) = (&self.events, lock)
            && let Err(error) = cache.unlock(&key, &token).await
        {
            tracing::warn!(%error, "inbox send lock release failed; TTL will heal");
        }
    }

    async fn graph_post(
        &self,
        path: &str,
        token: &str,
        body: Value,
    ) -> Result<Value, ProcessError> {
        let resp = self
            .client
            .post(format!("https://graph.facebook.com/v21.0/{path}"))
            .bearer_auth(token)
            .json(&body)
            .timeout(Duration::from_secs(15))
            .send()
            .await
            .map_err(|e| ProcessError::Retryable(format!("inbox_provider_unavailable: {e}")))?;
        let status = resp.status().as_u16();
        let v: Value = resp.json().await.unwrap_or(Value::Null);
        if (200..300).contains(&status) {
            return Ok(v);
        }
        let msg = v
            .pointer("/error/message")
            .and_then(Value::as_str)
            .unwrap_or("provider refused send")
            .to_string();
        if status == 429 || status >= 500 {
            Err(ProcessError::Retryable(format!(
                "inbox_provider_transient: HTTP {status} {msg}"
            )))
        } else {
            Err(ProcessError::Unrecoverable(format!(
                "inbox_provider_refused: HTTP {status} {msg}"
            )))
        }
    }

    /// Stuck-send sweep heal (Node D4, Boss round-6): QUEUED
    /// outbound older than 90s whose enqueue was lost or whose
    /// worker was down gets a real provider attempt here; a
    /// refusal settles FAILED with the reason, a transient error
    /// stays QUEUED for the next sweep, and anything older than
    /// 15 minutes settles FAILED instead of clock-forever.
    pub async fn sweep_stuck(&self) -> Result<Value, ProcessError> {
        let tenants = self.sweep.tenants("inbox-stuck-sweep", None).await?;
        let healed = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let failed = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let (ok, bad) = sweep_each(&tenants, "inbox-send", |tenant| {
            let healed = Arc::clone(&healed);
            let failed = Arc::clone(&failed);
            async move {
                let rows: Vec<(String, i64)> = tenant_tx(&self.db, tenant, |conn| {
                    Box::pin(async move {
                        sqlx::query_as(
                            r#"SELECT id, EXTRACT(EPOCH FROM (now() - "createdAt"))::bigint
                               FROM "InboxMessage"
                               WHERE tenant_id = $1::uuid AND direction = 'OUTBOUND'
                                 AND status = 'QUEUED'
                                 AND "createdAt" < now() - interval '90 seconds'
                               ORDER BY "createdAt" ASC LIMIT 50"#,
                        )
                        .bind(tenant)
                        .fetch_all(&mut *conn)
                        .await
                        .map_err(db_retry)
                    })
                })
                .await?;
                for (mid, age_secs) in rows {
                    match self.attempt_send(&tenant.to_string(), &mid).await {
                        Ok(_) => {
                            healed.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                        }
                        Err(e) => {
                            let settle =
                                matches!(e, ProcessError::Unrecoverable(_)) || age_secs > 900;
                            if settle {
                                let reason = if age_secs > 900 {
                                    format!(
                                        "inbox_send_timeout: queued {age_secs}s; {}",
                                        e.message()
                                    )
                                } else {
                                    e.message().to_string()
                                };
                                self.mark_failed(&tenant.to_string(), &mid, &reason).await?;
                                failed.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                            }
                        }
                    }
                }
                Ok(())
            }
        })
        .await?;
        Ok(json!({"ok": true, "tenants": ok, "tenantErrors": bad,
                  "healed": healed.load(std::sync::atomic::Ordering::SeqCst), "failed": failed.load(std::sync::atomic::Ordering::SeqCst)}))
    }

    async fn provider_send(
        &self,
        channel: &str,
        loaded: &Loaded,
        token: &str,
    ) -> Result<String, ProcessError> {
        let recipient = loaded.conversation["externalThreadId"]
            .as_str()
            .unwrap_or_default()
            .to_string();
        let account = loaded.connection["externalAccountId"]
            .as_str()
            .unwrap_or_default()
            .to_string();
        let body_text = loaded.message["body"].as_str().unwrap_or_default();
        let metadata = loaded.message.get("metadata").cloned().unwrap_or(json!({}));
        let attachment = metadata.get("attachment").cloned();
        match channel {
            "MESSENGER" | "INSTAGRAM" => {
                let mut message = json!({});
                if let Some(att) = &attachment {
                    let kind = att["kind"].as_str().unwrap_or("file");
                    let att_type = match kind {
                        "image" | "video" | "voice" | "file" => {
                            if kind == "voice" {
                                "audio"
                            } else {
                                kind
                            }
                        }
                        _ => "file",
                    };
                    message["attachment"] = json!({
                        "type": att_type,
                        "payload": {"url": self.absolutize(att["url"].as_str().unwrap_or_default())?,
                                    "is_reusable": true}
                    });
                } else {
                    message["text"] = json!(body_text);
                }
                if let Some(qr) = metadata.get("quickReplies").and_then(Value::as_array) {
                    message["quick_replies"] = Value::Array(
                        qr.iter()
                            .filter_map(|q| {
                                let title = q.as_str().or_else(|| q["title"].as_str())?;
                                Some(json!({"content_type": "text", "title": title,
                                            "payload": title}))
                            })
                            .collect(),
                    );
                }
                let v = self
                    .graph_post(
                        &format!("{account}/messages"),
                        token,
                        json!({"recipient": {"id": recipient},
                               "messaging_type": "RESPONSE",
                               "message": message}),
                    )
                    .await?;
                Ok(v["message_id"].as_str().unwrap_or_default().to_string())
            }
            "WHATSAPP" => {
                let mut payload = json!({
                    "messaging_product": "whatsapp",
                    "recipient_type": "individual",
                    "to": recipient,
                });
                if let Some(tpl) = metadata.get("template") {
                    payload["type"] = json!("template");
                    payload["template"] = json!({
                        "name": tpl["name"],
                        "language": {"code": tpl["language"].as_str().unwrap_or("en")},
                    });
                    if let Some(params) = tpl.get("parameters").and_then(Value::as_array)
                        && !params.is_empty()
                    {
                        payload["template"]["components"] = json!([{
                            "type": "body",
                            "parameters": params.iter().map(|p| json!({
                                "type": "text",
                                "text": p.as_str().unwrap_or_default()
                            })).collect::<Vec<_>>()
                        }]);
                    }
                } else if let Some(att) = &attachment {
                    let kind = att["kind"].as_str().unwrap_or("document");
                    let (ty, key) = match kind {
                        "image" => ("image", "image"),
                        "video" => ("video", "video"),
                        "voice" => ("audio", "audio"),
                        _ => ("document", "document"),
                    };
                    payload["type"] = json!(ty);
                    payload[key] = json!({
                        "link": self.absolutize(att["url"].as_str().unwrap_or_default())?
                    });
                    if !body_text.is_empty() && ty != "audio" {
                        payload[key]["caption"] = json!(body_text);
                    }
                } else {
                    payload["type"] = json!("text");
                    payload["text"] = json!({"body": body_text});
                }
                let v = self
                    .graph_post(&format!("{account}/messages"), token, payload)
                    .await?;
                Ok(v.pointer("/messages/0/id")
                    .and_then(Value::as_str)
                    .unwrap_or_default()
                    .to_string())
            }
            "TIKTOK" => Err(ProcessError::Unrecoverable(
                "inbox_tiktok_send_not_ported: TikTok send API shape not in evidence".into(),
            )),
            other => Err(ProcessError::Unrecoverable(format!(
                "inbox_channel_unsupported: {other}"
            ))),
        }
    }
}

impl InboxSender for DbInboxSender {
    fn attempt_send<'a>(
        &'a self,
        tenant_id: &'a str,
        message_id: &'a str,
    ) -> BoxFuture<'a, Result<Value, ProcessError>> {
        Box::pin(async move {
            let tenant = tenant_uuid(tenant_id)?;
            let Some(loaded) = self.load(tenant, message_id).await? else {
                return Err(ProcessError::Unrecoverable(format!(
                    "inbox_message_missing: {message_id}"
                )));
            };
            let status = loaded.message["status"].as_str().unwrap_or_default();
            let direction = loaded.message["direction"].as_str().unwrap_or_default();
            if status != "QUEUED" || direction != "OUTBOUND" {
                // Idempotent redelivery / already settled.
                return Ok(json!({"ok": true, "skipped": status}));
            }
            let channel = loaded.conversation["channel"]
                .as_str()
                .unwrap_or_default()
                .to_string();
            if channel == "WEBSITE" {
                // Website messages are SENT at insert; never queued.
                return Ok(json!({"ok": true, "skipped": "website"}));
            }
            if loaded.connection.is_null() {
                return Err(ProcessError::Unrecoverable(
                    "inbox_channel_connection_missing".into(),
                ));
            }
            if loaded.connection["status"].as_str() != Some("CONNECTED") {
                return Err(ProcessError::Unrecoverable(
                    "inbox_channel_disconnected".into(),
                ));
            }
            let token = self.token(&loaded.connection)?;
            let conversation_id = loaded.message["conversationId"]
                .as_str()
                .unwrap_or_default()
                .to_string();
            // Serialise same-thread provider calls under queue
            // concurrency; duplicate jobs (socket+HTTP race both
            // enqueue) wait here, then reload and settle-skip.
            let lock = self
                .acquire_conversation_lock(tenant_id, &conversation_id)
                .await;
            let result = async {
                if self.events.is_some() {
                    // Another attempt may have settled this row
                    // while we waited for the lock (or while it was
                    // held past our wait cap).
                    if let Some(fresh) = self.load(tenant, message_id).await? {
                        let fresh_status = fresh.message["status"].as_str().unwrap_or_default();
                        if fresh_status != "QUEUED" {
                            return Ok(json!({"ok": true, "skipped": fresh_status}));
                        }
                    }
                }
                let external_id = self.provider_send(&channel, &loaded, &token).await?;
                let mid = message_id.to_string();
                let ext = external_id.clone();
                tenant_tx(&self.db, tenant, |conn| {
                    Box::pin(async move {
                        sqlx::query(
                            r#"UPDATE "InboxMessage"
                               SET status = 'SENT', "externalMessageId" = $3,
                                   attempts = attempts + 1, "lastError" = NULL,
                                   "updatedAt" = now()
                               WHERE tenant_id = $1::uuid AND id = $2
                                 AND status = 'QUEUED'"#,
                        )
                        .bind(tenant)
                        .bind(&mid)
                        .bind(&ext)
                        .execute(&mut *conn)
                        .await
                        .map_err(db_retry)?;
                        Ok::<(), ProcessError>(())
                    })
                })
                .await?;
                // Tick clears now, not on the client's 5s poll.
                self.publish_settled(settle_event(
                    tenant_id,
                    &conversation_id,
                    Some(&channel),
                    message_id,
                    "SENT",
                    Some(&external_id),
                    None,
                ))
                .await;
                Ok(json!({"ok": true, "sent": true, "externalMessageId": external_id}))
            }
            .await;
            self.release_conversation_lock(lock).await;
            result
        })
    }

    fn sweep_stuck<'a>(&'a self) -> BoxFuture<'a, Result<Value, ProcessError>> {
        Box::pin(async move { DbInboxSender::sweep_stuck(self).await })
    }

    fn mark_failed<'a>(
        &'a self,
        tenant_id: &'a str,
        message_id: &'a str,
        reason: &'a str,
    ) -> BoxFuture<'a, Result<(), ProcessError>> {
        Box::pin(async move {
            let tenant = tenant_uuid(tenant_id)?;
            let (mid, reason) = (message_id.to_string(), reason.to_string());
            let reason_tx = reason.clone();
            let conversation_id = tenant_tx(&self.db, tenant, |conn| {
                Box::pin(async move {
                    let row: Option<(String,)> = sqlx::query_as(
                        r#"UPDATE "InboxMessage"
                           SET status = 'FAILED', "lastError" = $3,
                               attempts = attempts + 1, "updatedAt" = now()
                           WHERE tenant_id = $1::uuid AND id = $2
                             AND status = 'QUEUED'
                           RETURNING "conversationId""#,
                    )
                    .bind(tenant)
                    .bind(&mid)
                    .bind(&reason_tx)
                    .fetch_optional(&mut *conn)
                    .await
                    .map_err(db_retry)?;
                    Ok::<_, ProcessError>(row.map(|(conv,)| conv))
                })
            })
            .await?;
            // Failed bubble + reason now, not on the 5s poll.
            if let Some(conversation_id) = conversation_id {
                self.publish_settled(settle_event(
                    tenant_id,
                    &conversation_id,
                    None,
                    message_id,
                    "FAILED",
                    None,
                    Some(&reason),
                ))
                .await;
            }
            Ok(())
        })
    }
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn absolutize_relative_attachment() {
        let s = DbInboxSender {
            db: Arc::new(
                ecomate_db::DbPool::connect_lazy(
                    ecomate_db::PoolConfig::from_env_map(
                        ecomate_db::DbKind::Tenant,
                        &std::collections::HashMap::from([(
                            "DATABASE_URL".to_string(),
                            "postgres://u:p@127.0.0.1:1/db".to_string(),
                        )]),
                    )
                    .unwrap(),
                )
                .unwrap(),
            ),
            cipher: None,
            client: reqwest::Client::new(),
            public_base: "https://shop.example.com/".into(),
            sweep: TenantSweep { platform: None },
            events: None,
        };
        assert_eq!(
            s.absolutize("/api/files?key=x").unwrap(),
            "https://shop.example.com/api/files?key=x"
        );
        assert_eq!(
            s.absolutize("https://cdn/x.png").unwrap(),
            "https://cdn/x.png"
        );
        // No public base: relative attachment URL is a named
        // terminal failure, not a relative URL handed to Meta.
        let bare = DbInboxSender {
            public_base: String::new(),
            ..s
        };
        assert!(matches!(
            bare.absolutize("/api/files?key=x"),
            Err(ProcessError::Unrecoverable(_))
        ));
    }

    #[test]
    fn settle_event_is_thin_patch() {
        let sent = settle_event(
            "t1",
            "c1",
            Some("MESSENGER"),
            "m1",
            "SENT",
            Some("mid.1"),
            None,
        );
        assert_eq!(sent["type"], "inbox.message-updated");
        assert_eq!(sent["tenantId"], "t1");
        assert_eq!(sent["conversationId"], "c1");
        assert_eq!(sent["messageId"], "m1");
        assert_eq!(sent["status"], "SENT");
        assert_eq!(sent["externalMessageId"], "mid.1");
        assert!(sent.get("message").is_none());
        let failed = settle_event("t1", "c1", None, "m1", "FAILED", None, Some("refused"));
        assert_eq!(failed["status"], "FAILED");
        assert_eq!(failed["lastError"], "refused");
    }
}
