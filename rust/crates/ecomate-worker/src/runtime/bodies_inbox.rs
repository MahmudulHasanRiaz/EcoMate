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
use ecomate_domain::inbox::{Channel, MessagingWindow, messaging_window};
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

/// Percent-decode one query component, case-insensitively
/// (`%2f`, `%2F`, `%2e` all decode; malformed `%` stays literal).
fn percent_decode(raw: &str) -> String {
    let bytes = raw.as_bytes();
    let mut out: Vec<u8> = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%'
            && i + 2 < bytes.len()
            && let (Some(hi), Some(lo)) = (
                (bytes[i + 1] as char).to_digit(16),
                (bytes[i + 2] as char).to_digit(16),
            )
        {
            out.push((hi * 16 + lo) as u8);
            i += 3;
        } else {
            out.push(bytes[i]);
            i += 1;
        }
    }
    String::from_utf8_lossy(&out).into_owned()
}

/// Extension for an extensionless stored name, from the
/// attachment MIME type first, then its kind. Meta/WhatsApp
/// fetchers refuse extensionless media (format read from the
/// URL path), so the cosmetic segment must carry one.
fn media_extension(kind: Option<&str>, mime: Option<&str>) -> Option<&'static str> {
    let mime = mime
        .unwrap_or_default()
        .split(';')
        .next()
        .unwrap_or_default()
        .trim()
        .to_ascii_lowercase();
    let by_mime = match mime.as_str() {
        "image/jpeg" => Some("jpg"),
        "image/png" => Some("png"),
        "image/gif" => Some("gif"),
        "image/webp" => Some("webp"),
        "video/mp4" => Some("mp4"),
        "video/quicktime" => Some("mov"),
        "video/webm" => Some("webm"),
        "audio/mp4" | "audio/x-m4a" | "audio/m4a" => Some("m4a"),
        "audio/mpeg" => Some("mp3"),
        "audio/ogg" => Some("ogg"),
        "audio/wav" | "audio/x-wav" => Some("wav"),
        "audio/aac" => Some("aac"),
        "application/pdf" => Some("pdf"),
        _ => None,
    };
    by_mime.or(match kind {
        Some("image") => Some("jpg"),
        Some("video") => Some("mp4"),
        Some("voice") => Some("m4a"),
        Some("sticker") => Some("webp"),
        _ => None,
    })
}

/// Meta's fetcher reads the format from the URL path extension
/// and Content-Type. Our file URLs carry the name only in the
/// key query, with no path extension, and Instagram refused the
/// voice note as unsupported format. Rewrite to a path that
/// ends with the file name (same handler, cosmetic segment),
/// appending a kind/MIME-derived extension when the stored
/// name has none.
fn provider_media_url(
    url: &str,
    kind: Option<&str>,
    mime: Option<&str>,
    name_hint: Option<&str>,
) -> String {
    let Some(pos) = url.find("/api/files?") else {
        return url.to_string();
    };
    let query = &url[pos + "/api/files?".len()..];
    // The key value ends at the next query param; decode it
    // (any %XX case) before taking the leaf name, so
    // `key=...%2fvoice%2fabc%2em4a` yields `abc.m4a`, not the
    // first path segment.
    let key_value = query
        .split('&')
        .find_map(|pair| pair.strip_prefix("key="))
        .unwrap_or(query);
    let decoded = percent_decode(key_value);
    let leaf = decoded.rsplit('/').next().unwrap_or(&decoded);
    let mut name: String = leaf
        .chars()
        .take_while(|c| c.is_ascii_alphanumeric() || "._-".contains(*c))
        .collect();
    let has_ext = name
        .rsplit_once('.')
        .is_some_and(|(stem, ext)| !stem.is_empty() && !ext.is_empty());
    if kind == Some("voice") && has_ext && !name.to_ascii_lowercase().ends_with(".m4a") {
        // Voice bytes are always normalized AAC M4A now; a
        // legacy .mp4/.aac cosmetic name makes Instagram read
        // the attachment as video/unsupported. Segment is
        // cosmetic only — the key query still names the object.
        if let Some((stem, _)) = name.rsplit_once('.') {
            name = format!("{stem}.m4a");
        }
    }
    if !has_ext {
        // Extensionless stored name: borrow the extension from
        // the attachment name when it carries one, else derive
        // it from MIME/kind. No derivable extension = unchanged
        // URL (never invent a format the bytes may not be).
        let hint_ext = name_hint
            .and_then(|n| n.rsplit('/').next())
            .and_then(|n| n.rsplit_once('.'))
            .map(|(_, ext)| ext.to_ascii_lowercase())
            .filter(|ext| {
                !ext.is_empty() && ext.len() <= 8 && ext.chars().all(|c| c.is_ascii_alphanumeric())
            });
        let ext = hint_ext.or_else(|| media_extension(kind, mime).map(str::to_string));
        let Some(ext) = ext else {
            return url.to_string();
        };
        if name.is_empty() || name.starts_with('.') {
            name = "media".to_string();
        }
        name = format!("{name}.{ext}");
    }
    format!("{}/api/files/{}?{}", &url[..pos], name, query)
}

/// Definitive voice-URL verdict from a range probe. Meta
/// fetches the attachment URL itself; handing it a URL that
/// serves octet-stream / 404 / zero bytes earns only an opaque
/// format refusal, so verify Content-Type audio/mp4 plus a
/// real length (Content-Range total on 206, Content-Length
/// on a range-ignoring 200) before the Graph call.
fn voice_probe_error(
    status: u16,
    content_type: Option<&str>,
    content_range: Option<&str>,
    content_length: Option<u64>,
) -> Option<String> {
    let ct = content_type
        .unwrap_or_default()
        .split(';')
        .next()
        .unwrap_or_default()
        .trim()
        .to_ascii_lowercase();
    if ct != "audio/mp4" {
        return Some(format!(
            "content-type {ct:?} is not audio/mp4 (HTTP {status})"
        ));
    }
    match status {
        206 => {
            // bytes 0-0/<total>
            let total = content_range
                .and_then(|r| r.rsplit('/').next())
                .and_then(|t| t.trim().parse::<u64>().ok());
            match total {
                Some(total) if total > 0 => None,
                _ => Some(format!(
                    "206 without a positive Content-Range total: {content_range:?}"
                )),
            }
        }
        200 => match content_length {
            Some(len) if len > 0 => None,
            _ => Some("200 without a positive Content-Length".to_string()),
        },
        _ => Some(format!("HTTP {status}")),
    }
}

/// One-line container summary for the IG voice log: brand +
/// box order prove what bytes Meta was handed, without logging
/// the capability URL/key or the token.
fn voice_container_summary(bytes: &[u8]) -> String {
    let brand = if bytes.len() >= 12 && &bytes[4..8] == b"ftyp" {
        String::from_utf8_lossy(&bytes[8..12]).trim().to_string()
    } else {
        "none".to_string()
    };
    let pos = |needle: &[u8]| bytes.windows(needle.len()).position(|w| w == needle);
    format!(
        "brand={brand} moov_before_mdat={} mp4a={} edts={}",
        matches!((pos(b"moov"), pos(b"mdat")), (Some(a), Some(b)) if a < b),
        pos(b"mp4a").is_some(),
        pos(b"edts").is_some()
    )
}

/// Attachment Upload API body (Meta: `message` JSON part +
/// exactly one `filedata` file part). Hand-rolled: the
/// workspace reqwest has no multipart feature, and this is
/// the only multipart call in the worker.
fn multipart_voice_upload(boundary: &str, bytes: &[u8]) -> Vec<u8> {
    let mut body = Vec::with_capacity(bytes.len() + 512);
    body.extend_from_slice(
        format!(
            "--{boundary}\r\nContent-Disposition: form-data; name=\"message\"\r\n\r\n\
             {{\"attachment\":{{\"type\":\"audio\",\"payload\":{{\"is_reusable\":true}}}}}}\r\n\
             --{boundary}\r\nContent-Disposition: form-data; name=\"filedata\"; \
             filename=\"voice.m4a\"\r\nContent-Type: audio/mp4\r\n\r\n"
        )
        .as_bytes(),
    );
    body.extend_from_slice(bytes);
    body.extend_from_slice(format!("\r\n--{boundary}--\r\n").as_bytes());
    body
}

struct Loaded {
    message: Value,
    conversation: Value,
    connection: Value,
    last_inbound_ms: Option<i64>,
}

impl DbInboxSender {
    async fn load(&self, tenant: Uuid, message_id: &str) -> Result<Option<Loaded>, ProcessError> {
        let mid = message_id.to_string();
        tenant_tx(&self.db, tenant, |conn| {
            Box::pin(async move {
                let row: Option<(Value, Value, Value, Option<i64>)> = sqlx::query_as(
                    r#"SELECT row_to_json(m), row_to_json(c), row_to_json(conn),
                              (SELECT (extract(epoch FROM max(im."createdAt")) * 1000)::bigint
                                 FROM "InboxMessage" im
                                WHERE im.tenant_id = $1::uuid
                                  AND im."conversationId" = c.id
                                  AND im.direction = 'INBOUND')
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
                Ok(row.map(
                    |(message, conversation, connection, last_inbound_ms)| Loaded {
                        message,
                        conversation,
                        connection,
                        last_inbound_ms,
                    },
                ))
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
    fn absolutize(
        &self,
        url: &str,
        kind: Option<&str>,
        mime: Option<&str>,
        name_hint: Option<&str>,
    ) -> Result<String, ProcessError> {
        if url.starts_with("http://") || url.starts_with("https://") {
            return Ok(provider_media_url(url, kind, mime, name_hint));
        }
        if self.public_base.is_empty() {
            return Err(ProcessError::Unrecoverable(
                "inbox_attachment_url_not_public: PUBLIC_API_BASE_URL/MEDIA_PUBLIC_BASE_URL unset on worker"
                    .into(),
            ));
        }
        let absolute = format!(
            "{}/{}",
            self.public_base.trim_end_matches('/'),
            url.trim_start_matches('/')
        );
        Ok(provider_media_url(&absolute, kind, mime, name_hint))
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

    /// Atomic per-message provider claim (voice-duplicate root):
    /// duplicate jobs (socket+HTTP race, BullMQ redelivery, stuck
    /// sweep racing a job, Redis lock unwired/expired) all read
    /// QUEUED and each called the provider, so the recipient got
    /// the voice note twice. One UPDATE wins the claim token;
    /// losers skip. A claim older than 120s is stale (provider
    /// call caps at 15s) and may be taken over after a crash.
    async fn claim_send(
        &self,
        tenant: Uuid,
        message_id: &str,
    ) -> Result<Option<String>, ProcessError> {
        let token = Uuid::new_v4().to_string();
        let mid = message_id.to_string();
        let claim = token.clone();
        let won: Option<(String,)> = tenant_tx(&self.db, tenant, |conn| {
            Box::pin(async move {
                sqlx::query_as(
                    r#"UPDATE "InboxMessage"
                       SET metadata = COALESCE(metadata, '{}'::jsonb)
                             || jsonb_build_object(
                                  'sendClaimToken', $3::text,
                                  'sendClaimAt',
                                  extract(epoch FROM now())::bigint),
                           "updatedAt" = now()
                       WHERE tenant_id = $1::uuid AND id = $2
                         AND status = 'QUEUED' AND direction = 'OUTBOUND'
                         AND (metadata->>'sendClaimToken' IS NULL
                              OR COALESCE((metadata->>'sendClaimAt')::bigint, 0)
                                   < extract(epoch FROM now())::bigint - 120)
                       RETURNING id"#,
                )
                .bind(tenant)
                .bind(&mid)
                .bind(&claim)
                .fetch_optional(&mut *conn)
                .await
                .map_err(db_retry)
            })
        })
        .await?;
        Ok(won.map(|_| token))
    }

    /// Release our claim after a transient provider error so the
    /// BullMQ retry / next sweep can claim immediately instead of
    /// waiting out the stale window. Token-guarded: never clears
    /// a newer claim.
    async fn release_claim(&self, tenant: Uuid, message_id: &str, token: &str) {
        let mid = message_id.to_string();
        let claim = token.to_string();
        let _ = tenant_tx(&self.db, tenant, |conn| {
            Box::pin(async move {
                sqlx::query(
                    r#"UPDATE "InboxMessage"
                       SET metadata = metadata - 'sendClaimToken' - 'sendClaimAt'
                       WHERE tenant_id = $1::uuid AND id = $2
                         AND metadata->>'sendClaimToken' = $3"#,
                )
                .bind(tenant)
                .bind(&mid)
                .bind(&claim)
                .execute(&mut *conn)
                .await
                .map_err(db_retry)?;
                Ok::<(), ProcessError>(())
            })
        })
        .await;
    }

    /// Range-probe a voice URL (bytes=0-0) before handing it
    /// to Meta. A definitive mismatch (wrong Content-Type,
    /// 404, zero length) fails named here instead of as an
    /// opaque IG format refusal. A transport error only logs:
    /// worker->public-base hairpin can fail where Meta's fetch
    /// would succeed, and breaking working Messenger voice on
    /// our own probe would be worse than letting Graph judge.
    async fn verify_voice_url(&self, url: &str) -> Result<(), ProcessError> {
        let resp = self
            .client
            .get(url)
            .header(reqwest::header::RANGE, "bytes=0-0")
            .timeout(Duration::from_secs(5))
            .send()
            .await;
        let resp = match resp {
            Ok(r) => r,
            Err(error) => {
                tracing::warn!(%error, "voice URL probe unreachable; letting Meta fetch judge");
                return Ok(());
            }
        };
        let status = resp.status().as_u16();
        let header = |name: reqwest::header::HeaderName| {
            resp.headers()
                .get(name)
                .and_then(|v| v.to_str().ok())
                .map(str::to_string)
        };
        let content_type = header(reqwest::header::CONTENT_TYPE);
        let content_range = header(reqwest::header::CONTENT_RANGE);
        let content_length =
            header(reqwest::header::CONTENT_LENGTH).and_then(|v| v.trim().parse::<u64>().ok());
        if let Some(reason) = voice_probe_error(
            status,
            content_type.as_deref(),
            content_range.as_deref(),
            content_length,
        ) {
            return Err(ProcessError::Unrecoverable(format!(
                "inbox_voice_url_invalid: {reason}"
            )));
        }
        Ok(())
    }

    /// Instagram voice via the Attachment Upload API binary
    /// `filedata` part, then send by `attachment_id` (Meta
    /// docs: audio aac/m4a/wav/mp4, 25MB; upload once with
    /// is_reusable, send payload.attachment_id). The URL-send
    /// path kept earning IG's opaque "attachment format is not
    /// supported" even after the bytes were verified AAC-LC
    /// faststart M4A, a .m4a path and audio/mp4 Content-Type:
    /// Meta's fetcher (robots, query-string key, range probe,
    /// host) was the remaining variable, and binary upload
    /// removes it entirely. A refusal here is therefore proof
    /// about the bytes/account, named by stage + Meta code.
    /// Returns None only when our own fetch of the stored file
    /// fails at transport level (worker hairpin), where Meta's
    /// fetch might still succeed: caller falls back to the
    /// URL payload instead of breaking a send that could work.
    async fn upload_ig_voice(
        &self,
        account: &str,
        token: &str,
        media_url: &str,
    ) -> Result<Option<String>, ProcessError> {
        let resp = match self
            .client
            .get(media_url)
            .timeout(Duration::from_secs(10))
            .send()
            .await
        {
            Ok(r) => r,
            Err(error) => {
                tracing::warn!(
                    %error,
                    "IG voice own-fetch unreachable; falling back to URL payload"
                );
                return Ok(None);
            }
        };
        let status = resp.status().as_u16();
        if status != 200 {
            return Err(ProcessError::Unrecoverable(format!(
                "inbox_voice_url_invalid: HTTP {status} fetching stored voice"
            )));
        }
        let bytes = resp
            .bytes()
            .await
            .map_err(|e| ProcessError::Retryable(format!("inbox_voice_fetch_failed: {e}")))?;
        if bytes.is_empty() || bytes.len() > 25 * 1024 * 1024 {
            return Err(ProcessError::Unrecoverable(format!(
                "inbox_voice_url_invalid: stored voice is {} bytes",
                bytes.len()
            )));
        }
        tracing::info!(
            bytes = bytes.len(),
            container = %voice_container_summary(&bytes),
            "IG voice binary upload"
        );
        let boundary = format!("ecomate-voice-{}", Uuid::new_v4().simple());
        let resp = self
            .client
            .post(format!(
                "https://graph.facebook.com/v21.0/{account}/message_attachments"
            ))
            .bearer_auth(token)
            .header(
                reqwest::header::CONTENT_TYPE,
                format!("multipart/form-data; boundary={boundary}"),
            )
            .body(multipart_voice_upload(&boundary, &bytes))
            .timeout(Duration::from_secs(30))
            .send()
            .await
            .map_err(|e| {
                ProcessError::Retryable(format!("inbox_ig_voice_upload_unavailable: {e}"))
            })?;
        let status = resp.status().as_u16();
        let v: Value = resp.json().await.unwrap_or(Value::Null);
        if !(200..300).contains(&status) {
            return Err(Self::graph_refusal(status, &v, "inbox_ig_voice_upload"));
        }
        let id = v["attachment_id"].as_str().unwrap_or_default();
        if id.is_empty() {
            return Err(ProcessError::Unrecoverable(
                "inbox_ig_voice_upload_no_id: Meta accepted the upload but returned no attachment_id"
                    .into(),
            ));
        }
        tracing::info!("IG voice attachment uploaded; sending by attachment_id");
        Ok(Some(id.to_string()))
    }

    /// Shared Graph refusal: Meta code/subcode/fbtrace in the
    /// log and the stored reason, stage-named so an upload
    /// refusal is never confused with a send refusal.
    fn graph_refusal(status: u16, v: &Value, stage: &str) -> ProcessError {
        let msg = v
            .pointer("/error/message")
            .and_then(Value::as_str)
            .unwrap_or("provider refused send")
            .to_string();
        let code = v.pointer("/error/code").and_then(Value::as_i64);
        let subcode = v.pointer("/error/error_subcode").and_then(Value::as_i64);
        let fbtrace_id = v
            .pointer("/error/fbtrace_id")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .to_string();
        tracing::warn!(
            status,
            stage,
            code = ?code,
            subcode = ?subcode,
            fbtrace_id = %fbtrace_id,
            error = %msg,
            "graph call refused"
        );
        let msg = match (code, subcode) {
            (Some(c), Some(sc)) => format!("{msg} (code {c}/{sc})"),
            (Some(c), None) => format!("{msg} (code {c})"),
            _ => msg,
        };
        if status == 429 || status >= 500 {
            ProcessError::Retryable(format!("{stage}_transient: HTTP {status} {msg}"))
        } else {
            ProcessError::Unrecoverable(format!("{stage}_refused: HTTP {status} {msg}"))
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
        Err(Self::graph_refusal(status, &v, "inbox_provider"))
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
                            // Age runs from metadata.queuedAt
                            // (stamped at insert and at every
                            // FAILED->QUEUED retry), not
                            // createdAt: a retried old message
                            // is a fresh queue entry, and the
                            // 15-minute timeout must not kill
                            // it on its first transient error.
                            r#"SELECT id,
                                 (extract(epoch FROM now())::bigint
                                  - COALESCE(
                                      (metadata->>'queuedAt')::bigint,
                                      extract(epoch FROM ("createdAt" AT TIME ZONE 'UTC'))::bigint))
                               FROM "InboxMessage"
                               WHERE tenant_id = $1::uuid AND direction = 'OUTBOUND'
                                 AND status = 'QUEUED'
                                 AND COALESCE(
                                       (metadata->>'queuedAt')::bigint,
                                       extract(epoch FROM ("createdAt" AT TIME ZONE 'UTC'))::bigint)
                                     < extract(epoch FROM now())::bigint - 90
                               ORDER BY COALESCE(
                                          (metadata->>'queuedAt')::bigint,
                                          extract(epoch FROM ("createdAt" AT TIME ZONE 'UTC'))::bigint) ASC
                               LIMIT 50"#,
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
                // Meta 24h standard window; 24h-7d a manual human
                // reply goes as MESSAGE_TAG/HUMAN_AGENT (needs Meta
                // Human Agent approval — refusal surfaces with its
                // code, never a fake tick); past 7d no API reply is
                // allowed until the customer writes again.
                let now_ms = std::time::SystemTime::now()
                    .duration_since(std::time::UNIX_EPOCH)
                    .map(|d| d.as_millis() as i64)
                    .unwrap_or(0);
                let window = messaging_window(
                    if channel == "INSTAGRAM" {
                        Channel::Instagram
                    } else {
                        Channel::Messenger
                    },
                    loaded.last_inbound_ms,
                    now_ms,
                );
                if window == MessagingWindow::Closed {
                    return Err(ProcessError::Unrecoverable(
                        "inbox_window_closed: Meta 24-hour window closed over 7 days ago;                          customer must message first"
                            .into(),
                    ));
                }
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
                    let media_url = self.absolutize(
                        att["url"].as_str().unwrap_or_default(),
                        att["kind"].as_str(),
                        att["mimeType"].as_str(),
                        att["name"].as_str(),
                    )?;
                    // IG voice: binary Attachment Upload +
                    // attachment_id (upload_ig_voice); the
                    // range probe only guards the URL payload
                    // Messenger still uses.
                    let payload = if channel == "INSTAGRAM" && kind == "voice" {
                        match self.upload_ig_voice(&account, token, &media_url).await? {
                            Some(id) => json!({"attachment_id": id}),
                            None => json!({"url": media_url, "is_reusable": true}),
                        }
                    } else {
                        if kind == "voice" {
                            self.verify_voice_url(&media_url).await?;
                        }
                        json!({"url": media_url, "is_reusable": true})
                    };
                    message["attachment"] = json!({
                        "type": att_type,
                        "payload": payload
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
                let mut payload = json!({"recipient": {"id": recipient},
                               "messaging_type": "RESPONSE",
                               "message": message});
                if window == MessagingWindow::HumanAgent {
                    // HUMAN_AGENT is a manual-human-reply tag
                    // only (Meta policy): an automated send
                    // (auto-reply rule, or no staff sender) must
                    // fail named here, never borrow the tag.
                    let manual = loaded.message["senderUserId"]
                        .as_str()
                        .is_some_and(|s| !s.is_empty())
                        && metadata.get("autoReplyRuleId").is_none();
                    if !manual {
                        return Err(ProcessError::Unrecoverable(
                            "inbox_human_agent_automated_forbidden: automated message cannot use the HUMAN_AGENT tag outside the 24-hour window"
                                .into(),
                        ));
                    }
                    payload["messaging_type"] = json!("MESSAGE_TAG");
                    payload["tag"] = json!("HUMAN_AGENT");
                }
                let v = self
                    .graph_post(&format!("{account}/messages"), token, payload)
                    .await?;
                Ok(v["message_id"].as_str().unwrap_or_default().to_string())
            }
            "WHATSAPP" => {
                // Outside the 24h customer-service window WhatsApp
                // accepts approved templates only; free-form would
                // bounce with 131047 after a provider round-trip.
                let now_ms = std::time::SystemTime::now()
                    .duration_since(std::time::UNIX_EPOCH)
                    .map(|d| d.as_millis() as i64)
                    .unwrap_or(0);
                if messaging_window(Channel::WhatsApp, loaded.last_inbound_ms, now_ms)
                    == MessagingWindow::TemplateOnly
                    && metadata.get("template").is_none()
                {
                    return Err(ProcessError::Unrecoverable(
                        "inbox_whatsapp_template_required: 24-hour window closed;                          send an approved template or wait for the customer to message"
                            .into(),
                    ));
                }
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
                        "link": self.absolutize(
                            att["url"].as_str().unwrap_or_default(),
                            att["kind"].as_str(),
                            att["mimeType"].as_str(),
                            att["name"].as_str())?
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
                // Another attempt may have settled this row while
                // we waited for the lock (or while it was held past
                // our wait cap, or Redis was never wired).
                if let Some(fresh) = self.load(tenant, message_id).await? {
                    let fresh_status = fresh.message["status"].as_str().unwrap_or_default();
                    if fresh_status != "QUEUED" {
                        return Ok(json!({"ok": true, "skipped": fresh_status}));
                    }
                }
                // Atomic claim: exactly one duplicate job calls the
                // provider. Losers skip; the winner settles, or its
                // claim goes stale after a crash and a retry wins.
                let Some(claim) = self.claim_send(tenant, message_id).await? else {
                    return Ok(json!({"ok": true, "skipped": "duplicate_in_flight"}));
                };
                let external_id = match self.provider_send(&channel, &loaded, &token).await {
                    Ok(id) => id,
                    Err(e) => {
                        if matches!(e, ProcessError::Retryable(_)) {
                            self.release_claim(tenant, message_id, &claim).await;
                        }
                        return Err(e);
                    }
                };
                let mid = message_id.to_string();
                let ext = external_id.clone();
                // Delivery/read webhooks can land before this
                // settle writes the external id; ingest buffers
                // those in AuditLog (inbox.delivery.buffered,
                // entityId = external id). Reconcile here so
                // the row settles straight to DELIVERED/READ
                // instead of regressing to a single tick.
                let settled_status: Option<String> = tenant_tx(&self.db, tenant, |conn| {
                    Box::pin(async move {
                        // Echo-race merge (P0 audit): if the
                        // provider echo webhook landed before
                        // this settle, ingest inserted a second
                        // OUTBOUND row (sender NULL, echo=true)
                        // carrying the external id. The staff
                        // row wins attribution; delete the echo
                        // duplicate in the same tx so settle
                        // cannot unique-violate or double-bubble.
                        if !ext.is_empty() {
                            // Reactions may have attached to the
                            // echo row (resolved by external id);
                            // repoint to the staff row, dropping
                            // unique-key collisions.
                            sqlx::query(
                                r#"DELETE FROM "InboxMessageReaction" r
                                    USING "InboxMessage" e
                                    WHERE r.tenant_id = $1::uuid
                                      AND r."messageId" = e.id
                                      AND e.tenant_id = $1::uuid
                                      AND e."externalMessageId" = $3
                                      AND e.id <> $2
                                      AND EXISTS (
                                        SELECT 1 FROM "InboxMessageReaction" x
                                         WHERE x.tenant_id = $1::uuid
                                           AND x."messageId" = $2
                                           AND x."actorKey" = r."actorKey")"#,
                            )
                            .bind(tenant)
                            .bind(&mid)
                            .bind(&ext)
                            .execute(&mut *conn)
                            .await
                            .map_err(db_retry)?;
                            sqlx::query(
                                r#"UPDATE "InboxMessageReaction" r
                                   SET "messageId" = $2
                                  FROM "InboxMessage" e
                                 WHERE r.tenant_id = $1::uuid
                                   AND r."messageId" = e.id
                                   AND e.tenant_id = $1::uuid
                                   AND e."externalMessageId" = $3
                                   AND e.id <> $2"#,
                            )
                            .bind(tenant)
                            .bind(&mid)
                            .bind(&ext)
                            .execute(&mut *conn)
                            .await
                            .map_err(db_retry)?;
                            sqlx::query(
                                r#"DELETE FROM "InboxMessage"
                                    WHERE tenant_id = $1::uuid
                                      AND "externalMessageId" = $3
                                      AND id <> $2
                                      AND direction = 'OUTBOUND'
                                      AND "senderUserId" IS NULL
                                      AND metadata->>'echo' = 'true'"#,
                            )
                            .bind(tenant)
                            .bind(&mid)
                            .bind(&ext)
                            .execute(&mut *conn)
                            .await
                            .map_err(db_retry)?;
                        }
                        let row: Option<(String,)> = sqlx::query_as(
                            r#"UPDATE "InboxMessage"
                               SET status = CASE
                                     WHEN EXISTS (
                                       SELECT 1 FROM "AuditLog" a
                                        WHERE a.tenant_id = $1::uuid
                                          AND a.action = 'inbox.delivery.buffered'
                                          AND a."entityId" = $3
                                          AND a.metadata->>'status' = 'READ')
                                     THEN 'READ'
                                     WHEN EXISTS (
                                       SELECT 1 FROM "AuditLog" a
                                        WHERE a.tenant_id = $1::uuid
                                          AND a.action = 'inbox.delivery.buffered'
                                          AND a."entityId" = $3
                                          AND a.metadata->>'status' = 'DELIVERED')
                                     THEN 'DELIVERED'
                                     ELSE 'SENT' END,
                                   "externalMessageId" = NULLIF($3, ''),
                                   attempts = attempts + 1, "lastError" = NULL,
                                   metadata = COALESCE(metadata, '{}'::jsonb)
                                     - 'sendClaimToken' - 'sendClaimAt',
                                   "updatedAt" = now()
                               WHERE tenant_id = $1::uuid AND id = $2
                                 AND status = 'QUEUED'
                               RETURNING status::text"#,
                        )
                        .bind(tenant)
                        .bind(&mid)
                        .bind(&ext)
                        .fetch_optional(&mut *conn)
                        .await
                        .map_err(db_retry)?;
                        Ok::<_, ProcessError>(row.map(|(status,)| status))
                    })
                })
                .await?;
                // Tick clears now, not on the client's 5s poll.
                // No row updated = a webhook already moved it
                // past QUEUED; publishing SENT would regress
                // the tick, so publish only our own settle.
                if let Some(status) = &settled_status {
                    self.publish_settled(settle_event(
                        tenant_id,
                        &conversation_id,
                        Some(&channel),
                        message_id,
                        status,
                        Some(&external_id),
                        None,
                    ))
                    .await;
                }
                let settled_status = settled_status.unwrap_or_else(|| "SENT".to_string());
                Ok(json!({"ok": true, "sent": true, "status": settled_status,
                          "externalMessageId": external_id}))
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
                               attempts = attempts + 1,
                               metadata = COALESCE(metadata, '{}'::jsonb)
                                 - 'sendClaimToken' - 'sendClaimAt',
                               "updatedAt" = now()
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
                            "TENANT_DATABASE_URL".to_string(),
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
            s.absolutize("/api/files?key=x", None, None, None).unwrap(),
            "https://shop.example.com/api/files?key=x"
        );
        assert_eq!(
            s.absolutize("https://cdn/x.png", None, None, None).unwrap(),
            "https://cdn/x.png"
        );
        // No public base: relative attachment URL is a named
        // terminal failure, not a relative URL handed to Meta.
        let bare = DbInboxSender {
            public_base: String::new(),
            ..s
        };
        assert!(matches!(
            bare.absolutize("/api/files?key=x", None, None, None),
            Err(ProcessError::Unrecoverable(_))
        ));
    }

    #[test]
    fn provider_media_url_carries_extension() {
        assert_eq!(
            provider_media_url(
                "https://shop.example.com/api/files?key=tenants%2Ft%2Finbox%2Fvoice%2Fabc-voice.m4a",
                Some("voice"),
                Some("audio/mp4"),
                None,
            ),
            "https://shop.example.com/api/files/abc-voice.m4a?key=tenants%2Ft%2Finbox%2Fvoice%2Fabc-voice.m4a"
        );
        // Lowercase/mixed percent-encoding decodes the same.
        assert_eq!(
            provider_media_url(
                "https://shop.example.com/api/files?key=tenants%2ft%2Fvoice%2fabc-voice%2em4a",
                Some("voice"),
                None,
                None,
            ),
            "https://shop.example.com/api/files/abc-voice.m4a?key=tenants%2ft%2Fvoice%2fabc-voice%2em4a"
        );
        // Extensionless stored name gains one from MIME, then kind.
        assert_eq!(
            provider_media_url(
                "https://shop.example.com/api/files?key=tenants%2Ft%2Fvoice%2Fabc123",
                Some("voice"),
                Some("audio/ogg; codecs=opus"),
                None,
            ),
            "https://shop.example.com/api/files/abc123.ogg?key=tenants%2Ft%2Fvoice%2Fabc123"
        );
        assert_eq!(
            provider_media_url(
                "https://shop.example.com/api/files?key=tenants%2Ft%2Fimages%2Fabc123",
                Some("image"),
                None,
                Some("photo.png"),
            ),
            "https://shop.example.com/api/files/abc123.png?key=tenants%2Ft%2Fimages%2Fabc123"
        );
        // Nothing derivable: URL unchanged, never invented.
        assert_eq!(
            provider_media_url(
                "https://shop.example.com/api/files?key=tenants%2Ft%2Fdocs%2Fabc123",
                Some("file"),
                Some("application/octet-stream"),
                None,
            ),
            "https://shop.example.com/api/files?key=tenants%2Ft%2Fdocs%2Fabc123"
        );
        assert_eq!(
            provider_media_url("https://cdn.example.com/x.png", None, None, None),
            "https://cdn.example.com/x.png"
        );
    }

    #[test]
    fn voice_url_forces_m4a_and_probe_verdict() {
        // Legacy .mp4 voice name -> .m4a cosmetic segment.
        assert_eq!(
            provider_media_url(
                "https://shop.example.com/api/files?key=tenants%2Ft%2Finbox%2Fvoice%2Fabc.mp4",
                Some("voice"),
                Some("audio/mp4"),
                None,
            ),
            "https://shop.example.com/api/files/abc.m4a?key=tenants%2Ft%2Finbox%2Fvoice%2Fabc.mp4"
        );
        // Range probe happy paths.
        assert_eq!(
            voice_probe_error(206, Some("audio/mp4"), Some("bytes 0-0/12345"), Some(1)),
            None
        );
        assert_eq!(
            voice_probe_error(200, Some("audio/mp4; charset=binary"), None, Some(12345)),
            None
        );
        // Definitive mismatches Meta would refuse opaquely.
        assert!(
            voice_probe_error(
                206,
                Some("application/octet-stream"),
                Some("bytes 0-0/9"),
                Some(1)
            )
            .is_some()
        );
        assert!(voice_probe_error(404, Some("audio/mp4"), None, Some(9)).is_some());
        assert!(voice_probe_error(206, Some("audio/mp4"), Some("bytes 0-0/0"), Some(1)).is_some());
        assert!(voice_probe_error(200, Some("audio/mp4"), None, Some(0)).is_some());
        assert!(voice_probe_error(200, None, None, Some(9)).is_some());
    }

    #[test]
    fn ig_voice_multipart_and_container_summary() {
        let bytes = b"\x00\x00\x00\x18ftypM4A \x00\x00\x02\x00....moov....mp4a....mdat....";
        let body = multipart_voice_upload("BOUNDARY", bytes);
        let text = String::from_utf8_lossy(&body);
        // Meta shape: message JSON part + exactly one filedata
        // part whose content type matches type=audio.
        assert!(text.contains(
            "name=\"message\"\r\n\r\n{\"attachment\":{\"type\":\"audio\",\"payload\":{\"is_reusable\":true}}}"
        ));
        assert!(text.contains("name=\"filedata\"; filename=\"voice.m4a\""));
        assert!(text.contains("Content-Type: audio/mp4"));
        assert!(text.ends_with("\r\n--BOUNDARY--\r\n"));
        // Voice bytes ride verbatim between the part headers
        // and the closing boundary.
        let start = body
            .windows(bytes.len())
            .position(|w| w == bytes)
            .expect("voice bytes verbatim");
        assert!(start > 0);
        assert_eq!(
            voice_container_summary(bytes),
            "brand=M4A moov_before_mdat=true mp4a=true edts=false"
        );
        let recorder = b"\x00\x00\x00\x18ftypM4A \x00\x00\x02\x00....mdat....moov.edts.mp4a";
        assert_eq!(
            voice_container_summary(recorder),
            "brand=M4A moov_before_mdat=false mp4a=true edts=true"
        );
        assert!(voice_container_summary(b"").starts_with("brand=none"));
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
