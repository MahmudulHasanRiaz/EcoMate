//! Provider webhooks + OAuth surface (wave 8): Meta/WhatsApp hub
//! verify, raw-body signature verify via ecomate-integrations,
//! event normalization + ingest SQL. Channel-app config + binding
//! resolve from platform-api internal endpoints (60s cache),
//! fail-closed — Node ChannelAppsClient parity. Ingest is also
//! gated on the tenant's channel micro (`inbox_*`): the effective
//! feature set comes from the platform registry (same snapshot
//! the guard enforces, incl. overrides/payment-pending/system),
//! cached 60s with stale-on-outage; no registry ever fetched =
//! fail closed, exactly like a binding miss. OAuth connect
//! pages/embedded-signup/callback provider legs remain honest 501.
//!
//! Ingest semantics (Go inbox-intake parity, ported 2026-12-28):
//! conversation+message land in ONE tenant transaction, so a
//! message-leg failure rolls the conversation back too (no
//! orphan); any ingest DB error answers 5xx `{"received":false}`
//! so the provider retries the batch, and the retry heals
//! exactly once (existing-conversation return + externalMessageId
//! dedupe). Binding/entitlement misses and unknown events stay
//! 200 (no retry storm, no plan-state oracle); signature failure
//! stays 401. No rate limiter runs on these routes, so signed
//! traffic can never be 429'd. Multi-event batches keep going
//! after a failed leg; the first error decides the 5xx.

use std::collections::{HashMap, HashSet};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use axum::Json;
use axum::body::Bytes;
use axum::extract::{Path, Query, State};
use axum::http::{HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use ecomate_core::error::HttpError;
use ecomate_db::{TxFuture, TxOptions, with_tenant};
use ecomate_integrations::webhook::{
    meta_channel, verify_meta_hub, verify_meta_signature, verify_tiktok_signature,
};
use serde_json::{Value, json};
use sqlx::PgConnection;
use uuid::Uuid;

use super::handlers::{ApiErr, err_response};
use super::repo;
use crate::guard::can_use;
use crate::inbox::{InboxState, spawn_meta_profile_enrichment, valid_profile_picture_url};

fn s(v: &Value) -> String {
    v.as_str().unwrap_or("").to_string()
}
fn rec(v: &Value) -> Value {
    if v.is_object() { v.clone() } else { json!({}) }
}
fn arr(v: &Value) -> Vec<Value> {
    v.as_array().cloned().unwrap_or_default()
}
fn num(v: &Value) -> f64 {
    v.as_f64()
        .or_else(|| v.as_str().and_then(|x| x.parse().ok()))
        .unwrap_or(0.0)
}
fn iso_from_ms(ms: f64) -> Option<String> {
    if ms == 0.0 {
        return None;
    }
    time::OffsetDateTime::from_unix_timestamp((ms / 1000.0) as i64)
        .ok()
        .and_then(|t| {
            t.format(&time::format_description::well_known::Rfc3339)
                .ok()
        })
}

// ── Channel apps client (platform internal, cached) ─────────────────

#[derive(Clone, Default)]
struct ChannelApps {
    meta_app_secret: Option<String>,
    meta_verify_token: Option<String>,
    tiktok_client_secret: Option<String>,
}

static APPS_CACHE: Mutex<Option<(ChannelApps, Instant)>> = Mutex::new(None);
type BindingCache = HashMap<String, (Option<(String, String)>, Instant)>;
static BINDING_CACHE: Mutex<Option<BindingCache>> = Mutex::new(None);

fn platform_base_secret() -> Option<(String, String)> {
    let base = std::env::var("PLATFORM_API_URL").unwrap_or_default();
    let secret = std::env::var("INTERNAL_SERVICE_SECRET").unwrap_or_default();
    let base = base.trim_end_matches('/').to_string();
    if base.is_empty() || secret.is_empty() {
        None
    } else {
        Some((base, secret))
    }
}

fn str_field(v: &Value) -> Option<String> {
    v.as_str()
        .map(|x| x.trim().to_string())
        .filter(|x| !x.is_empty())
}

async fn get_apps() -> ChannelApps {
    if let Ok(cache) = APPS_CACHE.lock()
        && let Some((apps, at)) = &*cache
        && at.elapsed() < Duration::from_secs(60)
    {
        return apps.clone();
    }
    let Some((base, secret)) = platform_base_secret() else {
        return ChannelApps::default();
    };
    let fetched = async {
        let client = reqwest::Client::builder()
            .timeout(Duration::from_secs(5))
            .build()
            .ok()?;
        let res = client
            .get(format!("{base}/internal/settings/inbox-channel-apps"))
            .header("x-platform-service-token", &secret)
            .send()
            .await
            .ok()?;
        if !res.status().is_success() {
            return None;
        }
        res.json::<Value>().await.ok()
    }
    .await;
    // Failed fetch is never cached (Node parity).
    let Some(body) = fetched else {
        return ChannelApps::default();
    };
    let apps = ChannelApps {
        meta_app_secret: str_field(&body["meta"]["appSecret"]),
        meta_verify_token: str_field(&body["meta"]["verifyToken"]),
        tiktok_client_secret: str_field(&body["tiktok"]["clientSecret"]),
    };
    if let Ok(mut cache) = APPS_CACHE.lock() {
        *cache = Some((apps.clone(), Instant::now()));
    }
    apps
}

fn percent_encode(value: &str) -> String {
    let mut out = String::with_capacity(value.len());
    for b in value.bytes() {
        match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => {
                out.push(b as char)
            }
            _ => out.push_str(&format!("%{b:02X}")),
        }
    }
    out
}

async fn resolve_binding(channel: &str, external_account_id: &str) -> Option<(String, String)> {
    let key = format!("{channel}|{external_account_id}");
    if let Ok(cache) = BINDING_CACHE.lock()
        && let Some(map) = &*cache
        && let Some((value, at)) = map.get(&key)
    {
        let ttl = if value.is_some() { 60 } else { 2 };
        if at.elapsed() < Duration::from_secs(ttl) {
            return value.clone();
        }
    }
    let value = async {
        let (base, secret) = platform_base_secret()?;
        let client = reqwest::Client::builder()
            .timeout(Duration::from_secs(5))
            .build()
            .ok()?;
        let url = format!(
            "{base}/internal/inbox-bindings/resolve?channel={}&externalAccountId={}",
            percent_encode(channel),
            percent_encode(external_account_id)
        );
        let res = client
            .get(url)
            .header("x-platform-service-token", &secret)
            .send()
            .await
            .ok()?;
        if !res.status().is_success() {
            return None;
        }
        let body = res.json::<Value>().await.ok()?;
        Some((
            str_field(&body["tenantId"])?,
            str_field(&body["connectionId"])?,
        ))
    }
    .await;
    if let Ok(mut cache) = BINDING_CACHE.lock() {
        let map = cache.get_or_insert_with(HashMap::new);
        if map.len() > 4096 {
            map.retain(|_, (_, at)| at.elapsed() < Duration::from_secs(60));
        }
        map.insert(key, (value.clone(), Instant::now()));
    }
    value
}

// ── Channel-micro entitlement (registry snapshot) ───────────────────

static REGISTRY_CACHE: Mutex<Option<(Value, Instant)>> = Mutex::new(None);

/// Catalogue micro per webhook channel wire value.
fn channel_feature_wire(channel: &str) -> Option<&'static str> {
    match channel {
        "MESSENGER" => Some("inbox_facebook"),
        "INSTAGRAM" => Some("inbox_instagram"),
        "WHATSAPP" => Some("inbox_whatsapp"),
        "TIKTOK" => Some("inbox_tiktok"),
        "WEBSITE" => Some("inbox_website_chat"),
        _ => None,
    }
}

/// Pure decision over a registry payload: system tenant holds
/// every inbox micro; others need the channel micro plus its
/// catalogue prerequisites in `plan.features`. Tenant absent /
/// plan absent / unknown channel = not entitled (fail closed).
fn registry_tenant_entitled(registry: &Value, tenant_id: &str, channel: &str) -> bool {
    let Some(feature) = channel_feature_wire(channel) else {
        return false;
    };
    let Some(tenant) = registry["tenants"]
        .as_array()
        .and_then(|rows| rows.iter().find(|t| t["id"].as_str() == Some(tenant_id)))
    else {
        return false;
    };
    if tenant["isSystem"].as_bool() == Some(true) {
        return true;
    }
    let held: HashSet<String> = tenant["plan"]["features"]
        .as_array()
        .map(|rows| {
            rows.iter()
                .filter_map(|f| f.as_str().map(str::to_string))
                .collect()
        })
        .unwrap_or_default();
    can_use(&held, feature)
}

/// Registry snapshot, 60s cache. A failed refresh serves the
/// stale snapshot (entitlement revocation waits out a platform
/// outage instead of dropping entitled tenants' messages);
/// never fetched = None = fail closed.
async fn fetch_registry() -> Option<Value> {
    if let Ok(cache) = REGISTRY_CACHE.lock()
        && let Some((value, at)) = &*cache
        && at.elapsed() < Duration::from_secs(60)
    {
        return Some(value.clone());
    }
    let fetched = async {
        let (base, secret) = platform_base_secret()?;
        let client = reqwest::Client::builder()
            .timeout(Duration::from_secs(5))
            .build()
            .ok()?;
        let res = client
            .get(format!("{base}/internal/tenants/registry"))
            .header("x-platform-service-token", &secret)
            .send()
            .await
            .ok()?;
        if !res.status().is_success() {
            return None;
        }
        res.json::<Value>().await.ok()
    }
    .await;
    match fetched {
        Some(value) => {
            if let Ok(mut cache) = REGISTRY_CACHE.lock() {
                *cache = Some((value.clone(), Instant::now()));
            }
            Some(value)
        }
        None => REGISTRY_CACHE
            .lock()
            .ok()
            .and_then(|cache| cache.as_ref().map(|(value, _)| value.clone())),
    }
}

async fn webhook_entitled(tenant_id: &str, channel: &str) -> bool {
    match fetch_registry().await {
        Some(registry) => registry_tenant_entitled(&registry, tenant_id, channel),
        None => false,
    }
}

// ── Hub verification ────────────────────────────────────────────────

async fn verify_hub(q: &HashMap<String, String>, path: &str) -> Response {
    let apps = get_apps().await;
    let expected = apps.meta_verify_token.as_deref().unwrap_or("");
    match verify_meta_hub(
        q.get("hub.mode").map(String::as_str),
        q.get("hub.verify_token").map(String::as_str),
        q.get("hub.challenge").map(String::as_str),
        expected,
    ) {
        Ok(challenge) => (StatusCode::OK, challenge).into_response(),
        Err(_) => err_response(
            &HttpError::unauthorized("Webhook verification failed"),
            path,
        ),
    }
}

pub async fn verify_meta(Query(q): Query<HashMap<String, String>>) -> Response {
    verify_hub(&q, "/api/webhooks/inbox/meta").await
}

pub async fn verify_whatsapp(Query(q): Query<HashMap<String, String>>) -> Response {
    verify_hub(&q, "/api/webhooks/inbox/whatsapp").await
}

// ── Meta events ─────────────────────────────────────────────────────

fn audio_mime_from_url(url: &str) -> Option<&'static str> {
    let clean = url.split(['?', '#']).next().unwrap_or("");
    let ext = clean.rsplit('.').next().unwrap_or("").to_lowercase();
    match ext.as_str() {
        "mp4" => Some("audio/mp4"),
        "m4a" => Some("audio/x-m4a"),
        "ogg" => Some("audio/ogg"),
        "mp3" => Some("audio/mpeg"),
        "wav" => Some("audio/wav"),
        "aac" => Some("audio/aac"),
        "amr" => Some("audio/amr"),
        "webm" => Some("audio/webm"),
        _ => None,
    }
}

fn meta_attachment(a: &Value) -> Value {
    let kind_raw = s(&a["type"]);
    let kind_raw = if kind_raw.is_empty() {
        "file".to_string()
    } else {
        kind_raw
    };
    let payload = rec(&a["payload"]);
    let coords = rec(&payload["coordinates"]);
    let url = s(&payload["url"]);
    let mut out = json!({
        "kind": if kind_raw == "audio" {
            "voice"
        } else if !payload["sticker_id"].is_null() {
            // Messenger like/sticker arrives type=image + sticker_id;
            // kind=image rendered it huge as a photo (Boss 2027-01-01).
            "sticker"
        } else {
            &kind_raw
        },
        "url": url,
    });
    if kind_raw == "audio" {
        let mime = str_field(&payload["mime_type"])
            .or_else(|| str_field(&a["mime_type"]))
            .or_else(|| audio_mime_from_url(&url).map(str::to_string));
        out["mimeType"] = json!(mime);
    }
    if !payload["sticker_id"].is_null() {
        out["stickerId"] = json!(payload["sticker_id"].to_string().trim_matches('"'));
    }
    if kind_raw == "location" {
        out["latitude"] = json!(num(&coords["lat"]).max(num(&payload["lat"])));
        out["longitude"] = json!(num(&coords["long"]).max(num(&payload["long"])));
        out["name"] = json!(str_field(&a["title"]));
    }
    if kind_raw == "story_mention" {
        out["storyMention"] = json!(true);
    }
    if !a["title"].is_null() {
        out["title"] = json!(s(&a["title"]));
    }
    out
}

/// Metadata for a Meta message's attachments: EVERY attachment
/// from the webhook `message.attachments[]` array is stored, in
/// order — several photos arrive on ONE message, so keeping only
/// the first loses the rest. `attachments` is always the full
/// array (even for one); singular `attachment` = first, kept for
/// older clients/worker send. The read wire re-exposes the array
/// (`wire_attachments`); both legs are required or clients render
/// exactly one photo.
fn meta_attachments_metadata(attachments: &[Value]) -> Value {
    // One like/sticker must never store twice (primary+standby or
    // singular+plural copies): dedupe by stickerId, else kind+url.
    let mut seen = std::collections::HashSet::new();
    let attachments: Vec<Value> = attachments
        .iter()
        .filter(|a| {
            let key = match a["stickerId"].as_str() {
                Some(id) if !id.is_empty() => format!("sticker:{id}"),
                _ => format!("{}|{}", s(&a["kind"]), s(&a["url"])),
            };
            seen.insert(key)
        })
        .cloned()
        .collect();
    let attachments = &attachments[..];
    let mut metadata = json!({});
    if let Some(first) = attachments.first() {
        metadata["attachment"] = first.clone();
        metadata["attachments"] = json!(attachments);
    }
    metadata
}

struct Ingest {
    tenant_id: Uuid,
    tid: String,
    connection_id: String,
    channel: String,
}

/// One ingest leg's outcome. Err = DB failure the provider must
/// retry (5xx); binding/entitlement misses never reach here.
type IngestResult<T> = Result<T, ApiErr>;

/// Keep-going batch accumulation (Go runJobs parity): later legs
/// still run, the first failure decides the response.
fn note_ingest(outcome: &mut IngestResult<()>, leg: IngestResult<()>) {
    if outcome.is_ok() {
        *outcome = leg;
    }
}

/// 200 only when every verified event was stored or deduped (or
/// dropped as a binding/entitlement miss upstream); 5xx on any
/// ingest failure so the provider retries — already-stored
/// events dedupe on retry. Never 429: no limiter on this path.
/// Publish DELIVERED/READ/FAILED tick patches after the ingest
/// transaction commits. These legs used to update the DB only,
/// so the sender's tick changed only after leaving and
/// re-entering the conversation (thread refetch). Thin
/// `inbox.message-updated` shape matches the worker settle
/// patch both clients already merge by messageId.
fn publish_status_patches(
    state: &Arc<InboxState>,
    ing: &Ingest,
    status: &str,
    patches: Vec<(String, String)>,
    last_error: Option<&str>,
) {
    let Some(publish) = &state.publish else {
        return;
    };
    for (conversation_id, message_id) in patches {
        publish(json!({
            "type": "inbox.message-updated", "tenantId": ing.tid,
            "conversationId": conversation_id, "channel": ing.channel,
            "messageId": message_id, "status": status,
            "lastError": last_error,
        }));
    }
}

fn finish_webhook(provider: &str, outcome: IngestResult<()>) -> Response {
    match outcome {
        Ok(()) => Json(json!({ "received": true })).into_response(),
        Err(e) => {
            tracing::error!(
                provider,
                status = e.0.status,
                "inbox webhook ingest failed; answering 5xx for provider retry"
            );
            (
                StatusCode::INTERNAL_SERVER_ERROR,
                Json(json!({ "received": false })),
            )
                .into_response()
        }
    }
}

impl Ingest {
    /// One tenant transaction for one ingest leg. An Err rolls
    /// the whole leg back (`with_tenant` contract).
    async fn tx<T, F>(&self, state: &Arc<InboxState>, f: F) -> IngestResult<T>
    where
        F: for<'c> FnOnce(&'c mut PgConnection) -> TxFuture<'c, T, ApiErr>,
    {
        with_tenant(&state.db, self.tenant_id, TxOptions::default(), f).await
    }

    /// Conversation + message in ONE transaction (Go parity):
    /// a message-leg failure leaves no orphan conversation, and
    /// the provider retry heals exactly once via the repo's
    /// existing-conversation return + externalMessageId dedupe.
    /// Realtime publish fires only after commit.
    #[allow(clippy::too_many_arguments)]
    async fn conversation_and_message(
        &self,
        state: &Arc<InboxState>,
        external_thread_id: &str,
        customer_name: Option<&str>,
        customer_phone: Option<&str>,
        customer_profile_picture_url: Option<&str>,
        direction: &str,
        external_id: &str,
        body: &str,
        metadata: &Value,
        provider_at: Option<&str>,
    ) -> IngestResult<String> {
        let (tid, conn, ch, thread) = (
            self.tid.clone(),
            self.connection_id.clone(),
            self.channel.clone(),
            external_thread_id.to_string(),
        );
        let (name, phone, picture) = (
            customer_name.map(str::to_string),
            customer_phone.map(str::to_string),
            customer_profile_picture_url.map(str::to_string),
        );
        let (dir, ext, text) = (
            direction.to_string(),
            external_id.to_string(),
            body.to_string(),
        );
        let meta = metadata.clone();
        let provider_at = provider_at.map(str::to_string);
        let preview = text.chars().take(200).collect::<String>();
        let conversation_id = self
            .tx(state, |c| {
                Box::pin(async move {
                    let cid = repo::ingest_conversation(
                        c,
                        &tid,
                        &conn,
                        &ch,
                        &thread,
                        name.as_deref(),
                        phone.as_deref(),
                        picture.as_deref(),
                    )
                    .await
                    .map_err(ApiErr::from)?;
                    repo::ingest_message(
                        c,
                        &tid,
                        &cid,
                        &dir,
                        &ext,
                        &text,
                        "SENT",
                        &meta,
                        &preview,
                        provider_at.as_deref(),
                    )
                    .await
                    .map_err(ApiErr::from)?;
                    Ok::<String, ApiErr>(cid)
                })
            })
            .await?;
        if let Some(publish) = &state.publish {
            publish(json!({
                "type": "inbox.updated", "tenantId": self.tid,
                "conversationId": conversation_id, "channel": self.channel,
            }));
        }
        Ok(conversation_id)
    }

    /// Messenger/Instagram real name + profile_pic enrichment
    /// (background, bounded, fail-soft to generated avatar).
    fn enrich_meta_profile(
        &self,
        state: &Arc<InboxState>,
        conversation_id: &str,
        external_thread_id: &str,
    ) {
        spawn_meta_profile_enrichment(
            state.clone(),
            self.tenant_id,
            vec![json!({
                "id": conversation_id,
                "channel": self.channel.clone(),
                "connectionId": self.connection_id.clone(),
                "externalThreadId": external_thread_id,
                "customerName": Value::Null,
                "customerProfilePictureUrl": Value::Null,
            })],
        );
    }
}

async fn binding_ingest(channel: &str, account_id: &str) -> Option<Ingest> {
    let (tenant_id, connection_id) = resolve_binding(channel, account_id).await?;
    // Channel-micro gate: a tenant whose plan no longer includes
    // this channel gets no ingest (webhook still answers
    // received=true, same as a binding miss — no provider retry
    // storm, no plan-state oracle).
    if !webhook_entitled(&tenant_id, channel).await {
        tracing::warn!(
            channel,
            "inbox webhook dropped: channel feature not entitled or registry unavailable"
        );
        return None;
    }
    let tenant_uuid = Uuid::parse_str(&tenant_id).ok()?;
    Some(Ingest {
        tenant_id: tenant_uuid,
        tid: tenant_id,
        connection_id,
        channel: channel.to_string(),
    })
}

async fn handle_meta_event(
    state: &Arc<InboxState>,
    channel: &str,
    account_id: &str,
    event: &Value,
    standby: bool,
) -> IngestResult<()> {
    // Binding/entitlement miss: drop silently, still 200 upstream.
    let Some(ing) = binding_ingest(channel, account_id).await else {
        return Ok(());
    };
    let sender_id = s(&event["sender"]["id"]);
    let recipient_id = s(&event["recipient"]["id"]);
    let timestamp = num(&event["timestamp"]);
    let tid = ing.tid.clone();
    let mut outcome: IngestResult<()> = Ok(());

    // Provider-event audit legs (standby/handover/optin/referral).
    let mut audit_kinds: Vec<(String, Value)> = Vec::new();
    if standby {
        audit_kinds.push((
            "handover.standby".into(),
            json!({ "recipientId": recipient_id }),
        ));
    }
    for key in [
        "pass_thread_control",
        "take_thread_control",
        "request_thread_control",
        "app_roles",
    ] {
        if !event[key].is_null() {
            audit_kinds.push((format!("handover.{key}"), rec(&event[key])));
        }
    }
    if !event["optin"].is_null() || !event["referral"].is_null() {
        let (kind, detail) = if !event["optin"].is_null() {
            ("messaging.optin", rec(&event["optin"]))
        } else {
            ("messaging.referral", rec(&event["referral"]))
        };
        audit_kinds.push((kind.into(), detail));
    }
    if !audit_kinds.is_empty() {
        let ch = channel.to_string();
        let tid2 = tid.clone();
        note_ingest(
            &mut outcome,
            ing.tx(state, |c| {
                Box::pin(async move {
                    for (kind, detail) in &audit_kinds {
                        repo::record_provider_event(c, &tid2, &ch, kind, detail)
                            .await
                            .map_err(ApiErr::from)?;
                    }
                    Ok::<(), ApiErr>(())
                })
            })
            .await,
        );
    }

    let message = rec(&event["message"]);
    let edit = rec(&event["message_edit"]);
    if !edit["mid"].is_null() || message["is_deleted"] == json!(true) {
        let ext = str_field(&edit["mid"])
            .or_else(|| str_field(&message["mid"]))
            .unwrap_or_default();
        let body = edit["text"].as_str().map(str::to_string);
        let deleted = message["is_deleted"] == json!(true) || edit["is_deleted"] == json!(true);
        let tid2 = ing.tid.clone();
        note_ingest(
            &mut outcome,
            ing.tx(state, |c| {
                Box::pin(async move {
                    repo::ingest_message_edit(c, &tid2, &ext, body.as_deref(), deleted)
                        .await
                        .map_err(ApiErr::from)
                })
            })
            .await,
        );
    } else if !message["mid"].is_null() {
        let is_echo = message["is_echo"] == json!(true);
        let attachments: Vec<Value> = arr(&message["attachments"])
            .iter()
            .map(meta_attachment)
            .collect();
        let thread = if is_echo {
            recipient_id.clone()
        } else {
            sender_id.clone()
        };
        let body = {
            let text = s(&message["text"]);
            if !text.is_empty() {
                text
            } else if let Some(first) = attachments.first() {
                format!("[{}]", first["kind"].as_str().unwrap_or("file"))
            } else {
                "[message]".to_string()
            }
        };
        let mut metadata = meta_attachments_metadata(&attachments);
        if let Some(qp) = str_field(&message["quick_reply"]["payload"]) {
            metadata["quickReplyPayload"] = json!(qp);
        }
        if !message["sticker_id"].is_null() {
            metadata["stickerId"] = json!(message["sticker_id"].to_string().trim_matches('"'));
        }
        if standby {
            metadata["standby"] = json!(true);
        }
        if is_echo {
            metadata["echo"] = json!(true);
            metadata["appId"] = json!(str_field(&message["app_id"]));
        }
        match ing
            .conversation_and_message(
                state,
                &thread,
                None,
                None,
                None,
                if is_echo { "OUTBOUND" } else { "INBOUND" },
                &s(&message["mid"]),
                &body,
                &metadata,
                iso_from_ms(timestamp).as_deref(),
            )
            .await
        {
            Ok(cid) => ing.enrich_meta_profile(state, &cid, &thread),
            Err(e) => note_ingest(&mut outcome, Err(e)),
        }
    }

    let postback = rec(&event["postback"]);
    if !postback["payload"].is_null() || !postback["title"].is_null() {
        let mid = str_field(&postback["mid"]).unwrap_or_else(|| {
            format!(
                "postback:{sender_id}:{timestamp}:{}",
                s(&postback["payload"])
            )
        });
        let body = {
            let title = s(&postback["title"]);
            if title.is_empty() {
                s(&postback["payload"])
            } else {
                title
            }
        };
        let metadata = json!({ "postback": {
            "title": s(&postback["title"]),
            "payload": s(&postback["payload"]),
            "referral": rec(&postback["referral"]),
        }});
        match ing
            .conversation_and_message(
                state,
                &sender_id,
                None,
                None,
                None,
                "INBOUND",
                &mid,
                &body,
                &metadata,
                iso_from_ms(timestamp).as_deref(),
            )
            .await
        {
            Ok(cid) => ing.enrich_meta_profile(state, &cid, &sender_id),
            Err(e) => note_ingest(&mut outcome, Err(e)),
        }
    }

    let reaction = rec(&event["reaction"]);
    if !reaction["mid"].is_null() {
        let action = s(&reaction["action"]);
        let raw = str_field(&reaction["emoji"])
            .or_else(|| str_field(&reaction["reaction"]))
            .unwrap_or_default();
        let emoji = if action == "unreact" {
            String::new()
        } else if raw == "love" {
            "❤️".to_string()
        } else {
            raw
        };
        let (tid2, target, actor) = (ing.tid.clone(), s(&reaction["mid"]), sender_id.clone());
        note_ingest(
            &mut outcome,
            ing.tx(state, |c| {
                Box::pin(async move {
                    repo::ingest_reaction(c, &tid2, &target, &emoji, &actor)
                        .await
                        .map_err(ApiErr::from)
                })
            })
            .await,
        );
    }

    for key in ["read", "seen"] {
        let read = rec(&event[key]);
        if !read["watermark"].is_null() || !read["mid"].is_null() {
            let wm = iso_from_ms(num(&read["watermark"]));
            let seen = str_field(&read["mid"]);
            // Conversation + watermark in one tx: no orphan
            // conversation if the watermark leg fails.
            let (tid2, conn, ch, thread) = (
                ing.tid.clone(),
                ing.connection_id.clone(),
                ing.channel.clone(),
                sender_id.clone(),
            );
            match ing
                .tx(state, |c| {
                    Box::pin(async move {
                        let cid = repo::ingest_conversation(
                            c, &tid2, &conn, &ch, &thread, None, None, None,
                        )
                        .await
                        .map_err(ApiErr::from)?;
                        repo::ingest_read_watermark(c, &tid2, &cid, wm.as_deref(), seen.as_deref())
                            .await
                            .map_err(ApiErr::from)
                    })
                })
                .await
            {
                Ok(patches) => publish_status_patches(state, &ing, "READ", patches, None),
                Err(e) => note_ingest(&mut outcome, Err(e)),
            }
        }
    }

    let delivery = rec(&event["delivery"]);
    let mids = arr(&delivery["mids"]);
    if !mids.is_empty() {
        let tid2 = ing.tid.clone();
        match ing
            .tx(state, |c| {
                Box::pin(async move {
                    let mut patches = Vec::new();
                    for mid in &mids {
                        patches.extend(
                            repo::ingest_status(c, &tid2, &s(mid), "DELIVERED", None)
                                .await
                                .map_err(ApiErr::from)?,
                        );
                    }
                    Ok::<_, ApiErr>(patches)
                })
            })
            .await
        {
            Ok(patches) => publish_status_patches(state, &ing, "DELIVERED", patches, None),
            Err(e) => note_ingest(&mut outcome, Err(e)),
        }
    } else if num(&delivery["watermark"]) != 0.0
        && let Some(wm) = iso_from_ms(num(&delivery["watermark"]))
    {
        let (tid2, conn, ch, thread) = (
            ing.tid.clone(),
            ing.connection_id.clone(),
            ing.channel.clone(),
            sender_id.clone(),
        );
        match ing
            .tx(state, |c| {
                Box::pin(async move {
                    let cid =
                        repo::ingest_conversation(c, &tid2, &conn, &ch, &thread, None, None, None)
                            .await
                            .map_err(ApiErr::from)?;
                    repo::ingest_delivery_watermark(c, &tid2, &cid, &wm)
                        .await
                        .map_err(ApiErr::from)
                })
            })
            .await
        {
            Ok(patches) => publish_status_patches(state, &ing, "DELIVERED", patches, None),
            Err(e) => note_ingest(&mut outcome, Err(e)),
        }
    }
    outcome
}

pub async fn meta_events(
    State(state): State<Arc<InboxState>>,
    headers: HeaderMap,
    raw: Bytes,
) -> Response {
    let path = "/api/webhooks/inbox/meta";
    let apps = get_apps().await;
    let secret = apps.meta_app_secret.as_deref().unwrap_or("");
    let header = headers
        .get("x-hub-signature-256")
        .and_then(|v| v.to_str().ok());
    if verify_meta_signature(header, Some(&raw), secret).is_err() {
        return err_response(&HttpError::unauthorized("Invalid webhook signature"), path);
    }
    let payload: Value = serde_json::from_slice(&raw).unwrap_or_else(|_| json!({}));
    let channel = match meta_channel(&s(&payload["object"])) {
        ecomate_integrations::webhook::Provider::Instagram => "INSTAGRAM",
        _ => "MESSENGER",
    };
    let mut outcome: IngestResult<()> = Ok(());
    for entry in arr(&payload["entry"]) {
        let account_id = s(&entry["id"]);
        for event in arr(&entry["messaging"]) {
            note_ingest(
                &mut outcome,
                handle_meta_event(&state, channel, &account_id, &event, false).await,
            );
        }
        for event in arr(&entry["standby"]) {
            note_ingest(
                &mut outcome,
                handle_meta_event(&state, channel, &account_id, &event, true).await,
            );
        }
    }
    finish_webhook("meta", outcome)
}

// ── WhatsApp events ─────────────────────────────────────────────────

async fn handle_whatsapp_message(
    state: &Arc<InboxState>,
    ing: &Ingest,
    msg: &Value,
    profile_name: &str,
    display_phone_number: &str,
) -> IngestResult<()> {
    let from = s(&msg["from"]);
    let kind = {
        let t = s(&msg["type"]);
        if t.is_empty() { "text".to_string() } else { t }
    };
    if kind == "reaction" {
        let reaction = rec(&msg["reaction"]);
        let (tid, target, emoji, actor) = (
            ing.tid.clone(),
            s(&reaction["message_id"]),
            s(&reaction["emoji"]),
            from.clone(),
        );
        return ing
            .tx(state, |c| {
                Box::pin(async move {
                    repo::ingest_reaction(c, &tid, &target, &emoji, &actor)
                        .await
                        .map_err(ApiErr::from)
                })
            })
            .await;
    }
    if kind == "edit" || kind == "revoke" {
        let inner = rec(&msg[kind.as_str()]);
        let edited = rec(&inner["message"]);
        let ext = str_field(&inner["original_message_id"])
            .or_else(|| str_field(&msg["original_message_id"]))
            .unwrap_or_default();
        let body = str_field(&edited["text"]["body"]).or_else(|| str_field(&msg["text"]["body"]));
        let deleted = kind == "revoke";
        let tid = ing.tid.clone();
        return ing
            .tx(state, |c| {
                Box::pin(async move {
                    repo::ingest_message_edit(c, &tid, &ext, body.as_deref(), deleted)
                        .await
                        .map_err(ApiErr::from)
                })
            })
            .await;
    }
    let mut metadata = json!({});
    let body = match kind.as_str() {
        "text" => s(&msg["text"]["body"]),
        "image" | "video" | "audio" | "voice" | "document" | "sticker" => {
            let media = rec(&msg[kind.as_str()]);
            let attach_kind = if kind == "voice" || kind == "audio" {
                "voice"
            } else {
                kind.as_str()
            };
            metadata["attachment"] = json!({
                "kind": attach_kind, "url": "",
                "providerMediaId": s(&media["id"]),
                "mimeType": str_field(&media["mime_type"]),
                "caption": str_field(&media["caption"]),
                "name": str_field(&media["filename"]),
                "sha256": str_field(&media["sha256"]),
                "animated": media["animated"] == json!(true),
            });
            let caption = s(&media["caption"]);
            if caption.is_empty() {
                format!("[{attach_kind}]")
            } else {
                caption
            }
        }
        "location" => {
            let loc = rec(&msg["location"]);
            let attachment = json!({
                "kind": "location", "url": "",
                "latitude": num(&loc["latitude"]),
                "longitude": num(&loc["longitude"]),
                "name": str_field(&loc["name"]),
                "address": str_field(&loc["address"]),
            });
            metadata["attachment"] = attachment.clone();
            metadata["location"] = attachment;
            str_field(&loc["name"])
                .or_else(|| str_field(&loc["address"]))
                .unwrap_or_else(|| "[location]".into())
        }
        "contacts" => {
            let list = arr(&msg["contacts"]);
            let first = list.first().cloned().unwrap_or_else(|| json!({}));
            let phones = arr(&first["phones"]);
            let emails = arr(&first["emails"]);
            metadata["contacts"] = json!(list);
            metadata["attachment"] = json!({
                "kind": "contact", "url": "", "contacts": list,
                "contact": {
                    "name": s(&first["name"]["formatted_name"]),
                    "phone": str_field(&phones.first().map(|p| p["phone"].clone()).unwrap_or(Value::Null))
                        .or_else(|| str_field(&phones.first().map(|p| p["wa_id"].clone()).unwrap_or(Value::Null)))
                        .unwrap_or_default(),
                    "email": str_field(&emails.first().map(|e| e["email"].clone()).unwrap_or(Value::Null)),
                    "organization": str_field(&first["org"]["company"]),
                },
            });
            str_field(&first["name"]["formatted_name"]).unwrap_or_else(|| "[contact]".into())
        }
        "interactive" => {
            let interactive = rec(&msg["interactive"]);
            let reply = if !interactive["button_reply"].is_null() {
                rec(&interactive["button_reply"])
            } else {
                rec(&interactive["list_reply"])
            };
            metadata["interactive"] = json!({
                "type": s(&interactive["type"]),
                "replyId": s(&reply["id"]),
                "title": s(&reply["title"]),
                "description": str_field(&reply["description"]),
            });
            str_field(&reply["title"]).unwrap_or_else(|| "[interactive]".into())
        }
        "button" => {
            let button = rec(&msg["button"]);
            metadata["button"] = json!({
                "text": s(&button["text"]), "payload": s(&button["payload"]),
            });
            str_field(&button["text"]).unwrap_or_else(|| "[button]".into())
        }
        "order" => {
            let order = rec(&msg["order"]);
            metadata["order"] = order.clone();
            str_field(&order["text"]).unwrap_or_else(|| "[order]".into())
        }
        other => {
            metadata["providerType"] = json!(other);
            if !msg[other].is_null() {
                metadata[other] = msg[other].clone();
            }
            format!("[{other}]")
        }
    };
    let body = if body.is_empty() {
        format!("[{kind}]")
    } else {
        body
    };
    let phone = if from.is_empty() {
        None
    } else {
        Some(format!("+{from}"))
    };
    // Self-message (coexistence echo): sender is our own
    // business number — a human reply, never a customer
    // message (no unread/reopen/waiting clock).
    let digits = |v: &str| v.chars().filter(|c| c.is_ascii_digit()).collect::<String>();
    let is_self = !from.is_empty()
        && !display_phone_number.is_empty()
        && digits(&from) == digits(display_phone_number);
    if is_self {
        metadata["echo"] = json!(true);
    }
    ing.conversation_and_message(
        state,
        &from,
        if profile_name.is_empty() {
            None
        } else {
            Some(profile_name)
        },
        phone.as_deref(),
        // WhatsApp API gives no customer photo: generated avatar.
        None,
        if is_self { "OUTBOUND" } else { "INBOUND" },
        &s(&msg["id"]),
        &body,
        &metadata,
        iso_from_ms(num(&msg["timestamp"]) * 1000.0).as_deref(),
    )
    .await
    .map(|_| ())
}

pub async fn whatsapp_events(
    State(state): State<Arc<InboxState>>,
    headers: HeaderMap,
    raw: Bytes,
) -> Response {
    let path = "/api/webhooks/inbox/whatsapp";
    let apps = get_apps().await;
    let secret = apps.meta_app_secret.as_deref().unwrap_or("");
    let header = headers
        .get("x-hub-signature-256")
        .and_then(|v| v.to_str().ok());
    if verify_meta_signature(header, Some(&raw), secret).is_err() {
        return err_response(&HttpError::unauthorized("Invalid webhook signature"), path);
    }
    let payload: Value = serde_json::from_slice(&raw).unwrap_or_else(|_| json!({}));
    let mut outcome: IngestResult<()> = Ok(());
    for entry in arr(&payload["entry"]) {
        for change in arr(&entry["changes"]) {
            let value = rec(&change["value"]);
            let phone_number_id = s(&value["metadata"]["phone_number_id"]);
            let Some(ing) = binding_ingest("WHATSAPP", &phone_number_id).await else {
                continue;
            };
            let contacts = arr(&value["contacts"]);
            let profile_name = contacts
                .first()
                .map(|c| s(&c["profile"]["name"]))
                .unwrap_or_default();
            for msg in arr(&value["messages"]) {
                note_ingest(
                    &mut outcome,
                    handle_whatsapp_message(
                        &state,
                        &ing,
                        &msg,
                        &profile_name,
                        &s(&value["metadata"]["display_phone_number"]),
                    )
                    .await,
                );
            }
            for status in arr(&value["statuses"]) {
                let mapped = match s(&status["status"]).as_str() {
                    "sent" => Some("SENT"),
                    "delivered" => Some("DELIVERED"),
                    "read" => Some("READ"),
                    // Voice note played = seen (truthful READ tick).
                    "played" => Some("READ"),
                    "failed" => Some("FAILED"),
                    _ => None,
                };
                if let Some(mapped) = mapped {
                    let errors = arr(&status["errors"]);
                    let error = errors
                        .first()
                        .and_then(|e| str_field(&e["title"]).or_else(|| str_field(&e["message"])));
                    let (tid, ext) = (ing.tid.clone(), s(&status["id"]));
                    let error_for_publish = error.clone();
                    match ing
                        .tx(&state, |c| {
                            Box::pin(async move {
                                repo::ingest_status(c, &tid, &ext, mapped, error.as_deref())
                                    .await
                                    .map_err(ApiErr::from)
                            })
                        })
                        .await
                    {
                        Ok(patches) => publish_status_patches(
                            &state,
                            &ing,
                            mapped,
                            patches,
                            error_for_publish.as_deref(),
                        ),
                        Err(e) => note_ingest(&mut outcome, Err(e)),
                    }
                }
            }
        }
    }
    finish_webhook("whatsapp", outcome)
}

// ── TikTok events ───────────────────────────────────────────────────

pub async fn tiktok_events(
    State(state): State<Arc<InboxState>>,
    headers: HeaderMap,
    raw: Bytes,
) -> Response {
    let path = "/api/webhooks/inbox/tiktok";
    let apps = get_apps().await;
    let secret = apps.tiktok_client_secret.as_deref().unwrap_or("");
    let header = headers
        .get("tiktok-signature")
        .and_then(|v| v.to_str().ok());
    let now_secs = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs_f64())
        .unwrap_or(0.0);
    if secret.is_empty() || verify_tiktok_signature(header, &raw, secret, now_secs).is_err() {
        return err_response(&HttpError::unauthorized("Invalid webhook signature"), path);
    }
    let payload: Value = serde_json::from_slice(&raw).unwrap_or_else(|_| json!({}));
    let event_type = str_field(&payload["event"])
        .or_else(|| str_field(&payload["event_type"]))
        .unwrap_or_default();
    let data = if payload["data"].is_object() {
        rec(&payload["data"])
    } else {
        rec(&payload["content"])
    };
    let business_id = str_field(&data["business_id"])
        .or_else(|| str_field(&payload["business_id"]))
        .unwrap_or_default();
    if business_id.is_empty() {
        return Json(json!({ "received": true })).into_response();
    }
    let Some(ing) = binding_ingest("TIKTOK", &business_id).await else {
        return Json(json!({ "received": true })).into_response();
    };
    let conversation_ext = s(&data["conversation_id"]);

    if event_type == "im_mark_read_msg" || event_type.contains("mark_read") {
        let seen = str_field(&data["message_id"]).or_else(|| str_field(&data["read_message_id"]));
        let wm = iso_from_ms(num(&data["timestamp"]) * 1000.0);
        let (tid, conn, ch, thread) = (
            ing.tid.clone(),
            ing.connection_id.clone(),
            ing.channel.clone(),
            conversation_ext.clone(),
        );
        let outcome = ing
            .tx(&state, |c| {
                Box::pin(async move {
                    let cid =
                        repo::ingest_conversation(c, &tid, &conn, &ch, &thread, None, None, None)
                            .await
                            .map_err(ApiErr::from)?;
                    repo::ingest_read_watermark(c, &tid, &cid, wm.as_deref(), seen.as_deref())
                        .await
                        .map_err(ApiErr::from)
                })
            })
            .await;
        return finish_webhook(
            "tiktok",
            match outcome {
                Ok(patches) => {
                    publish_status_patches(&state, &ing, "READ", patches, None);
                    Ok(())
                }
                Err(e) => Err(e),
            },
        );
    }

    let reaction = rec(&data["reaction"]);
    if event_type.contains("reaction")
        || !reaction["message_id"].is_null()
        || !data["reaction_emoji"].is_null()
    {
        let target = str_field(&reaction["message_id"])
            .or_else(|| str_field(&data["message_id"]))
            .unwrap_or_default();
        let emoji = if s(&reaction["action"]) == "unreact" {
            String::new()
        } else {
            str_field(&reaction["emoji"])
                .or_else(|| str_field(&data["reaction_emoji"]))
                .or_else(|| str_field(&data["emoji"]))
                .unwrap_or_default()
        };
        let actor = str_field(&data["sender_id"])
            .or_else(|| str_field(&data["from_user_id"]))
            .unwrap_or_else(|| conversation_ext.clone());
        let tid = ing.tid.clone();
        let outcome = ing
            .tx(&state, |c| {
                Box::pin(async move {
                    repo::ingest_reaction(c, &tid, &target, &emoji, &actor)
                        .await
                        .map_err(ApiErr::from)
                })
            })
            .await;
        return finish_webhook("tiktok", outcome);
    }

    if event_type != "im_receive_msg" {
        return Json(json!({ "received": true })).into_response();
    }
    let message_type = str_field(&data["message_type"])
        .or_else(|| str_field(&data["type"]))
        .unwrap_or_default()
        .to_uppercase();
    let mut metadata = json!({});
    let mut body = str_field(&data["text"]["body"])
        .or_else(|| str_field(&data["body"]))
        .unwrap_or_default();
    for kind in ["image", "video", "sticker", "audio", "file"] {
        let media = rec(&data[kind]);
        if message_type == kind.to_uppercase()
            || !media["url"].is_null()
            || !media["media_id"].is_null()
            || !media["sticker_id"].is_null()
        {
            let media_url = str_field(&media["url"])
                .or_else(|| str_field(&media["media_url"]))
                .unwrap_or_default();
            let attach_kind = if kind == "audio" { "voice" } else { kind };
            metadata["attachment"] = json!({
                "kind": attach_kind,
                "url": media_url,
                "providerMediaId": str_field(&media["media_id"])
                    .or_else(|| str_field(&media["sticker_id"])),
                "mimeType": str_field(&media["mime_type"]).or_else(|| {
                    if kind == "audio" {
                        audio_mime_from_url(&media_url).map(str::to_string)
                    } else {
                        None
                    }
                }),
                "width": if num(&media["width"]) == 0.0 { Value::Null } else { json!(num(&media["width"])) },
                "height": if num(&media["height"]) == 0.0 { Value::Null } else { json!(num(&media["height"])) },
                "durationSeconds": if num(&media["duration"]) == 0.0 { Value::Null } else { json!(num(&media["duration"])) },
            });
            if body.is_empty() {
                body = format!("[{attach_kind}]");
            }
            break;
        }
    }
    let sender = if data["sender"].is_object() {
        rec(&data["sender"])
    } else if data["from_user"].is_object() {
        rec(&data["from_user"])
    } else {
        rec(&data["user"])
    };
    let name = str_field(&data["sender_name"])
        .or_else(|| str_field(&data["nickname"]))
        .or_else(|| str_field(&data["username"]))
        .or_else(|| str_field(&sender["nickname"]))
        .or_else(|| str_field(&sender["display_name"]))
        .or_else(|| str_field(&sender["username"]))
        .or_else(|| str_field(&sender["name"]));
    let profile_picture = tiktok_profile_picture(&data, &sender);
    // Self-message: sender is the business account itself —
    // human reply, never customer inbound.
    let sender_id = str_field(&data["sender_id"])
        .or_else(|| str_field(&data["from_user_id"]))
        .or_else(|| str_field(&sender["id"]))
        .unwrap_or_default();
    let is_self = !sender_id.is_empty() && sender_id == business_id;
    if is_self {
        metadata["echo"] = json!(true);
    }
    let body = if body.is_empty() {
        "[message]".to_string()
    } else {
        body
    };
    let outcome = ing
        .conversation_and_message(
            &state,
            &conversation_ext,
            name.as_deref(),
            None,
            profile_picture.as_deref(),
            if is_self { "OUTBOUND" } else { "INBOUND" },
            &s(&data["message_id"]),
            &body,
            &metadata,
            {
                let raw = [
                    num(&data["timestamp"]),
                    num(&data["create_time"]),
                    num(&data["created_at"]),
                ]
                .into_iter()
                .find(|v| *v > 0.0)
                .unwrap_or(0.0);
                let ms = if raw > 1e12 { raw } else { raw * 1000.0 };
                iso_from_ms(ms)
            }
            .as_deref(),
        )
        .await
        .map(|_| ());
    finish_webhook("tiktok", outcome)
}

/// TikTok customer avatar when the webhook payload carries one.
/// Field shape is not yet provider-proven (see task report), so this
/// is tolerant capture only: absent/invalid = generated avatar,
/// never a fabricated URL.
fn tiktok_profile_picture(data: &Value, sender: &Value) -> Option<String> {
    let candidates = [
        &data["sender_avatar_url"],
        &data["sender_profile_picture_url"],
        &data["avatar_url"],
        &data["profile_picture_url"],
        &sender["avatar_url"],
        &sender["avatarUrl"],
        &sender["profile_picture_url"],
        &sender["profile_pic"],
        &sender["avatar"],
    ];
    candidates
        .into_iter()
        .find_map(|value| valid_profile_picture_url(value.as_str()))
}

// ── OAuth surface (provider legs honest 501) ────────────────────────

fn html_error(message: &str) -> Response {
    let clean: String = message
        .chars()
        .filter(|c| !matches!(c, '<' | '>' | '&'))
        .collect();
    (
        StatusCode::BAD_REQUEST,
        [("content-type", "text/html"), ("cache-control", "no-store")],
        format!("<!doctype html><title>EcoMate</title><p>{clean}</p>"),
    )
        .into_response()
}

pub async fn whatsapp_connect(Query(_q): Query<HashMap<String, String>>) -> Response {
    // Embedded Signup page generation (signed-state verify + JS SDK
    // page) is the channels OAuth lane; never fabricate the page.
    html_error("not yet ported (wave 8: whatsapp connect page)")
}

pub async fn whatsapp_connect_redirect(Query(_q): Query<HashMap<String, String>>) -> Response {
    html_error("not yet ported (wave 8: whatsapp connect redirect)")
}

pub async fn whatsapp_embedded_signup(Json(body): Json<Value>) -> Response {
    let bounded = |v: &Value, max: usize| {
        v.as_str()
            .filter(|x| !x.is_empty() && x.len() <= max)
            .map(str::to_string)
    };
    let code = bounded(&body["code"], 2048);
    let state = bounded(&body["state"], 4096);
    if code.is_none() || state.is_none() {
        return err_response(
            &HttpError::unauthorized("Invalid connect request"),
            "/api/inbox/oauth/whatsapp/embedded-signup",
        );
    }
    (
        StatusCode::NOT_IMPLEMENTED,
        Json(json!({ "message": "not yet ported (wave 8: whatsapp embedded signup exchange)" })),
    )
        .into_response()
}

pub async fn oauth_callback(
    Path(_channel): Path<String>,
    Query(_q): Query<HashMap<String, String>>,
) -> Response {
    html_error("Connection failed: not yet ported (wave 8: oauth callback exchange)")
}

#[cfg(test)]
#[allow(clippy::expect_used, clippy::panic, clippy::unwrap_used)]
mod tests {
    use super::*;

    #[test]
    fn meta_attachment_audio_is_voice() {
        let a = meta_attachment(&json!({
            "type": "audio",
            "payload": { "url": "https://cdn.example.com/v.ogg?x=1" }
        }));
        assert_eq!(a["kind"], "voice");
        assert_eq!(a["mimeType"], "audio/ogg");
    }

    #[test]
    fn meta_multi_photo_ingest_stores_every_attachment() {
        // One Messenger webhook message, 3 photos in
        // message.attachments[]: all 3 stored in order, singular
        // = first for older clients.
        let message = json!({
            "mid": "mid.1",
            "attachments": [
                {"type": "image", "payload": {"url": "https://cdn/1.jpg"}},
                {"type": "image", "payload": {"url": "https://cdn/2.jpg"}},
                {"type": "image", "payload": {"url": "https://cdn/3.jpg"}},
            ],
        });
        let attachments: Vec<Value> = arr(&message["attachments"])
            .iter()
            .map(meta_attachment)
            .collect();
        let metadata = meta_attachments_metadata(&attachments);
        let stored = metadata["attachments"].as_array().expect("array");
        assert_eq!(stored.len(), 3);
        assert_eq!(stored[0]["url"], "https://cdn/1.jpg");
        assert_eq!(stored[2]["url"], "https://cdn/3.jpg");
        assert_eq!(metadata["attachment"]["url"], "https://cdn/1.jpg");
        // Single photo: array still stored (uniform contract).
        let one = meta_attachments_metadata(&attachments[..1]);
        assert_eq!(one["attachments"].as_array().map(Vec::len), Some(1));
        assert_eq!(meta_attachments_metadata(&[]), json!({}));
    }

    #[test]
    fn tiktok_avatar_capture_is_tolerant() {
        let data = json!({ "sender_avatar_url": "https://cdn.example.com/a.jpg" });
        assert_eq!(
            tiktok_profile_picture(&data, &json!({})).as_deref(),
            Some("https://cdn.example.com/a.jpg")
        );
        let sender = json!({ "avatar_url": "https://cdn.example.com/b.jpg" });
        assert_eq!(
            tiktok_profile_picture(&json!({}), &sender).as_deref(),
            Some("https://cdn.example.com/b.jpg")
        );
        assert_eq!(tiktok_profile_picture(&json!({}), &json!({})), None);
        assert_eq!(
            tiktok_profile_picture(
                &json!({ "avatar_url": "http://insecure.example.com/a.jpg" }),
                &json!({})
            ),
            None
        );
    }

    #[test]
    fn registry_entitlement_gate() {
        let registry = json!({"tenants": [
            {"id": "t1", "isSystem": false,
             "plan": {"features": ["admin_unified_inbox", "inbox_facebook"]}},
            {"id": "t2", "isSystem": false,
             "plan": {"features": ["inbox_whatsapp"]}},
            {"id": "sys", "isSystem": true, "plan": null},
            {"id": "t3", "isSystem": false, "plan": null},
        ]});
        assert!(registry_tenant_entitled(&registry, "t1", "MESSENGER"));
        assert!(!registry_tenant_entitled(&registry, "t1", "WHATSAPP"));
        // Dependency orphan: inbox_whatsapp without the parent.
        assert!(!registry_tenant_entitled(&registry, "t2", "WHATSAPP"));
        assert!(registry_tenant_entitled(&registry, "sys", "TIKTOK"));
        assert!(!registry_tenant_entitled(&registry, "t3", "MESSENGER"));
        assert!(!registry_tenant_entitled(&registry, "missing", "MESSENGER"));
        assert!(!registry_tenant_entitled(&registry, "t1", "BOGUS"));
        assert!(!registry_tenant_entitled(&json!({}), "t1", "MESSENGER"));
    }

    // ── Go ingest semantics port (transactional heal + 5xx) ──────

    #[tokio::test]
    async fn finish_webhook_ok_is_200_received() {
        let res = finish_webhook("meta", Ok(()));
        assert_eq!(res.status(), StatusCode::OK);
        let body = axum::body::to_bytes(res.into_body(), 1 << 20)
            .await
            .expect("body");
        assert_eq!(&body[..], br#"{"received":true}"#);
    }

    /// Signed traffic is never 429'd (no post-signature limiter):
    /// the only finish outcomes are 200 (stored/deduped/binding or
    /// entitlement miss) and 5xx (ingest failure → provider retry).
    #[tokio::test]
    async fn finish_webhook_ingest_error_is_5xx_never_429() {
        let res = finish_webhook("meta", Err(ApiErr(HttpError::internal())));
        assert_eq!(res.status(), StatusCode::INTERNAL_SERVER_ERROR);
        assert_ne!(res.status(), StatusCode::TOO_MANY_REQUESTS);
        let body = axum::body::to_bytes(res.into_body(), 1 << 20)
            .await
            .expect("body");
        assert_eq!(&body[..], br#"{"received":false}"#);
    }

    #[test]
    fn note_ingest_keeps_first_error_and_continues() {
        let mut outcome: IngestResult<()> = Ok(());
        note_ingest(&mut outcome, Ok(()));
        assert!(outcome.is_ok());
        note_ingest(&mut outcome, Err(ApiErr(HttpError::internal())));
        // Later legs still run (Go keep-going); a later success or
        // a later error never clears/replaces the first failure.
        note_ingest(&mut outcome, Ok(()));
        note_ingest(&mut outcome, Err(ApiErr(HttpError::new(503, "later"))));
        match outcome {
            Err(e) => assert_eq!(e.0.status, 500),
            Ok(()) => panic!("first ingest error must be kept"),
        }
    }

    fn unreachable_state() -> Arc<InboxState> {
        use ecomate_db::{DbKind, DbPool, PoolConfig};
        let pool = DbPool::connect_lazy(PoolConfig {
            kind: DbKind::Tenant,
            url: "postgres://u:p@127.0.0.1:1/ecomate".to_string(),
            max_connections: 1,
            prewarm: 0,
            idle_timeout: Duration::from_millis(1_000),
            acquire_timeout: Duration::from_millis(200),
            statement_timeout: Duration::from_millis(30_000),
            lock_timeout: Duration::from_millis(5_000),
            idle_in_transaction_timeout: Duration::from_millis(60_000),
        })
        .expect("lazy pool");
        Arc::new(InboxState {
            db: Arc::new(pool),
            publish: None,
            enqueue_send: None,
            provider_available: false,
        })
    }

    /// Ingest DB failure propagates (never swallowed into a silent
    /// 200): conversation+message against an unreachable DB errors,
    /// and finish_webhook turns that into the retryable 5xx.
    #[tokio::test]
    async fn conversation_and_message_db_failure_propagates_to_5xx() {
        let tenant_id = Uuid::parse_str("11111111-1111-4111-8111-111111111111").expect("uuid");
        let ing = Ingest {
            tenant_id,
            tid: tenant_id.to_string(),
            connection_id: "conn-1".to_string(),
            channel: "MESSENGER".to_string(),
        };
        let outcome = ing
            .conversation_and_message(
                &unreachable_state(),
                "psid-1",
                None,
                None,
                None,
                "INBOUND",
                "mid-1",
                "hello",
                &json!({}),
                None,
            )
            .await
            .map(|_| ());
        assert!(outcome.is_err(), "DB failure must not be swallowed");
        assert_eq!(
            finish_webhook("meta", outcome).status(),
            StatusCode::INTERNAL_SERVER_ERROR
        );
    }

    /// Failure injection against a real Postgres (throwaway DB
    /// only): a CHECK constraint makes the message leg fail after
    /// the conversation leg ran in the same tx — no orphan
    /// conversation may survive. Provider retry (same external id,
    /// constraint dropped) heals exactly once; a second retry
    /// dedupes (one message, unread stays 1).
    ///
    /// Run: INBOX_INGEST_TEST_DATABASE_URL=postgres://… \
    ///   cargo test -p ecomate-api --lib \
    ///   conversation_and_message_rolls_back -- --ignored
    #[tokio::test]
    #[ignore = "needs throwaway Postgres via INBOX_INGEST_TEST_DATABASE_URL"]
    async fn conversation_and_message_rolls_back_then_retry_heals_exactly_once() {
        use ecomate_db::{DbKind, DbPool, PoolConfig};
        let url = std::env::var("INBOX_INGEST_TEST_DATABASE_URL")
            .expect("set INBOX_INGEST_TEST_DATABASE_URL to a throwaway Postgres");
        let admin = sqlx::PgPool::connect(&url).await.expect("connect admin");
        sqlx::raw_sql(
            r#"
            CREATE TABLE IF NOT EXISTS "InboxConversation" (
              tenant_id UUID NOT NULL, id TEXT NOT NULL PRIMARY KEY,
              "connectionId" TEXT NOT NULL, channel TEXT NOT NULL,
              "externalThreadId" TEXT NOT NULL, "customerName" TEXT,
              "customerPhone" TEXT, status TEXT NOT NULL DEFAULT 'OPEN',
              "unreadCount" INTEGER NOT NULL DEFAULT 0,
              "lastMessageAt" TIMESTAMP(3), "lastMessagePreview" TEXT,
              "resolvedAt" TIMESTAMP(3),
              "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
              "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
              UNIQUE (tenant_id, "connectionId", "externalThreadId"));
            CREATE TABLE IF NOT EXISTS "InboxMessage" (
              tenant_id UUID NOT NULL, id TEXT NOT NULL PRIMARY KEY,
              "conversationId" TEXT NOT NULL, direction TEXT NOT NULL,
              body TEXT NOT NULL, "externalMessageId" TEXT,
              status TEXT NOT NULL DEFAULT 'RECORDED',
              attempts INTEGER NOT NULL DEFAULT 0, metadata JSONB,
              "mediaStatus" TEXT NOT NULL DEFAULT 'ACTIVE',
              "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
              "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
              UNIQUE (tenant_id, "externalMessageId"));
            "#,
        )
        .execute(&admin)
        .await
        .expect("create tables");
        sqlx::raw_sql(
            r#"ALTER TABLE "InboxMessage" DROP CONSTRAINT IF EXISTS ecomate_ingest_fail_inject;
               ALTER TABLE "InboxMessage" ADD CONSTRAINT ecomate_ingest_fail_inject
                 CHECK (body <> '__ecomate_ingest_fail_inject__');"#,
        )
        .execute(&admin)
        .await
        .expect("inject failure constraint");

        let tenant_id = Uuid::new_v4();
        let tid = tenant_id.to_string();
        let thread = format!("psid-{}", Uuid::new_v4());
        let ext = format!("mid-{}", Uuid::new_v4());
        let pool = DbPool::connect_lazy(PoolConfig {
            kind: DbKind::Tenant,
            url: url.clone(),
            max_connections: 2,
            prewarm: 0,
            idle_timeout: Duration::from_millis(1_000),
            acquire_timeout: Duration::from_millis(5_000),
            statement_timeout: Duration::from_millis(30_000),
            lock_timeout: Duration::from_millis(5_000),
            idle_in_transaction_timeout: Duration::from_millis(60_000),
        })
        .expect("lazy pool");
        let state = Arc::new(InboxState {
            db: Arc::new(pool),
            publish: None,
            enqueue_send: None,
            provider_available: false,
        });
        let attempt = |body: &'static str| {
            let (state, ext, thread) = (state.clone(), ext.clone(), thread.clone());
            let ing = Ingest {
                tenant_id,
                tid: tid.clone(),
                connection_id: "conn-1".to_string(),
                channel: "MESSENGER".to_string(),
            };
            async move {
                ing.conversation_and_message(
                    &state,
                    &thread,
                    None,
                    None,
                    None,
                    "INBOUND",
                    &ext,
                    body,
                    &json!({}),
                    None,
                )
                .await
            }
        };

        // 1) Message leg fails → whole tx rolls back, no orphan.
        let failed = attempt("__ecomate_ingest_fail_inject__").await;
        assert!(failed.is_err(), "injected message failure must error");
        let orphans: i64 = sqlx::query_scalar(
            r#"SELECT count(*) FROM "InboxConversation"
               WHERE tenant_id = $1::uuid AND "externalThreadId" = $2"#,
        )
        .bind(&tid)
        .bind(&thread)
        .fetch_one(&admin)
        .await
        .expect("count conversations");
        assert_eq!(orphans, 0, "message failure left an orphan conversation");

        // 2) Provider retry heals: conversation + message land.
        sqlx::raw_sql(
            r#"ALTER TABLE "InboxMessage" DROP CONSTRAINT IF EXISTS ecomate_ingest_fail_inject"#,
        )
        .execute(&admin)
        .await
        .expect("drop injection constraint");
        let cid = attempt("hello")
            .await
            .map_err(|e| e.0.status)
            .expect("retry heals");

        // 3) Second retry dedupes: still exactly one message.
        let cid2 = attempt("hello")
            .await
            .map_err(|e| e.0.status)
            .expect("second retry dedupes");
        assert_eq!(cid, cid2);
        let (messages, unread): (i64, i32) = sqlx::query_as(
            r#"SELECT (SELECT count(*) FROM "InboxMessage"
                        WHERE tenant_id = $1::uuid AND "externalMessageId" = $2),
                      (SELECT "unreadCount" FROM "InboxConversation" WHERE id = $3)"#,
        )
        .bind(&tid)
        .bind(&ext)
        .bind(&cid)
        .fetch_one(&admin)
        .await
        .expect("count messages");
        assert_eq!(messages, 1, "retry must heal exactly once");
        assert_eq!(unread, 1, "dedupe must not double-count unread");

        sqlx::query(r#"DELETE FROM "InboxMessage" WHERE tenant_id = $1::uuid"#)
            .bind(&tid)
            .execute(&admin)
            .await
            .expect("cleanup messages");
        sqlx::query(r#"DELETE FROM "InboxConversation" WHERE tenant_id = $1::uuid"#)
            .bind(&tid)
            .execute(&admin)
            .await
            .expect("cleanup conversations");
    }

    #[test]
    fn meta_attachment_location() {
        let a = meta_attachment(&json!({
            "type": "location",
            "title": "Dhaka",
            "payload": { "coordinates": { "lat": 23.8, "long": 90.4 } }
        }));
        assert_eq!(a["kind"], "location");
        assert_eq!(a["name"], "Dhaka");
    }
}
