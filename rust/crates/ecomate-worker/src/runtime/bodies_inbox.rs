//! Wave28 inbox-send body: load QUEUED outbound message +
//! conversation + connection, decrypt channel token, provider
//! send (Meta Graph Messenger/Instagram, WhatsApp Cloud),
//! settle SENT + externalMessageId guarded on QUEUED.
//! TikTok send API shape not in evidence: Unrecoverable named,
//! never fake. Token column name conflict in api tree
//! (accessTokenEnc vs accessToken): row_to_json + read either.

use std::sync::Arc;
use std::time::Duration;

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

    fn absolutize(&self, url: &str) -> String {
        if url.starts_with("http://") || url.starts_with("https://") || self.public_base.is_empty()
        {
            url.to_string()
        } else {
            format!(
                "{}/{}",
                self.public_base.trim_end_matches('/'),
                url.trim_start_matches('/')
            )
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
                        "payload": {"url": self.absolutize(att["url"].as_str().unwrap_or_default()),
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
                        "link": self.absolutize(att["url"].as_str().unwrap_or_default())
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
            Ok(json!({"ok": true, "sent": true, "externalMessageId": external_id}))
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
            tenant_tx(&self.db, tenant, |conn| {
                Box::pin(async move {
                    sqlx::query(
                        r#"UPDATE "InboxMessage"
                           SET status = 'FAILED', "lastError" = $3,
                               attempts = attempts + 1, "updatedAt" = now()
                           WHERE tenant_id = $1::uuid AND id = $2
                             AND status = 'QUEUED'"#,
                    )
                    .bind(tenant)
                    .bind(&mid)
                    .bind(&reason)
                    .execute(&mut *conn)
                    .await
                    .map_err(db_retry)?;
                    Ok::<(), ProcessError>(())
                })
            })
            .await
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
        };
        assert_eq!(
            s.absolutize("/api/files?key=x"),
            "https://shop.example.com/api/files?key=x"
        );
        assert_eq!(s.absolutize("https://cdn/x.png"), "https://cdn/x.png");
    }
}
