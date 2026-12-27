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

use std::collections::{HashMap, HashSet};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use axum::Json;
use axum::body::Bytes;
use axum::extract::{Path, Query, State};
use axum::http::{HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use ecomate_core::error::HttpError;
use ecomate_db::TxOptions;
use ecomate_db::with_tenant;
use ecomate_integrations::webhook::{
    meta_channel, verify_meta_hub, verify_meta_signature, verify_tiktok_signature,
};
use serde_json::{Value, json};
use uuid::Uuid;

use super::handlers::{ApiErr, err_response};
use super::repo;
use crate::guard::can_use;
use crate::inbox::{
    InboxState, spawn_meta_profile_enrichment, valid_profile_picture_url,
};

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
        "kind": if kind_raw == "audio" { "voice" } else { &kind_raw },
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

struct Ingest {
    tenant_id: Uuid,
    tid: String,
    connection_id: String,
    channel: String,
}

impl Ingest {
    async fn conversation(
        &self,
        state: &Arc<InboxState>,
        external_thread_id: &str,
        customer_name: Option<&str>,
        customer_phone: Option<&str>,
        customer_profile_picture_url: Option<&str>,
    ) -> Option<String> {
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
        with_tenant(&state.db, self.tenant_id, TxOptions::default(), |c| {
            Box::pin(async move {
                repo::ingest_conversation(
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
                .map_err(ApiErr::from)
            })
        })
        .await
        .ok()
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

    async fn message(
        &self,
        state: &Arc<InboxState>,
        conversation_id: &str,
        direction: &str,
        external_id: &str,
        body: &str,
        metadata: &Value,
    ) {
        let (tid, cid, dir, ext, text) = (
            self.tid.clone(),
            conversation_id.to_string(),
            direction.to_string(),
            external_id.to_string(),
            body.to_string(),
        );
        let meta = metadata.clone();
        let preview = text.chars().take(200).collect::<String>();
        let _ = with_tenant(&state.db, self.tenant_id, TxOptions::default(), |c| {
            Box::pin(async move {
                repo::ingest_message(c, &tid, &cid, &dir, &ext, &text, "SENT", &meta, &preview)
                    .await
                    .map_err(ApiErr::from)
            })
        })
        .await;
        if let Some(publish) = &state.publish {
            publish(json!({
                "type": "inbox.updated", "tenantId": self.tid,
                "conversationId": conversation_id, "channel": self.channel,
            }));
        }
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
) {
    let Some(ing) = binding_ingest(channel, account_id).await else {
        return;
    };
    let sender_id = s(&event["sender"]["id"]);
    let recipient_id = s(&event["recipient"]["id"]);
    let timestamp = num(&event["timestamp"]);
    let tid = ing.tid.clone();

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
        let _ = with_tenant(&state.db, ing.tenant_id, TxOptions::default(), |c| {
            Box::pin(async move {
                for (kind, detail) in &audit_kinds {
                    repo::record_provider_event(c, &tid, &ch, kind, detail)
                        .await
                        .map_err(ApiErr::from)?;
                }
                Ok::<(), ApiErr>(())
            })
        })
        .await;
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
        let _ = with_tenant(&state.db, ing.tenant_id, TxOptions::default(), |c| {
            Box::pin(async move {
                repo::ingest_message_edit(c, &tid2, &ext, body.as_deref(), deleted)
                    .await
                    .map_err(ApiErr::from)
            })
        })
        .await;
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
        if let Some(cid) = ing.conversation(state, &thread, None, None, None).await {
            ing.enrich_meta_profile(state, &cid, &thread);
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
            let mut metadata = json!({});
            if let Some(first) = attachments.first() {
                metadata["attachment"] = first.clone();
            }
            if attachments.len() > 1 {
                metadata["attachments"] = json!(attachments);
            }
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
            ing.message(
                state,
                &cid,
                if is_echo { "OUTBOUND" } else { "INBOUND" },
                &s(&message["mid"]),
                &body,
                &metadata,
            )
            .await;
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
        if let Some(cid) = ing.conversation(state, &sender_id, None, None, None).await {
            ing.enrich_meta_profile(state, &cid, &sender_id);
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
            ing.message(state, &cid, "INBOUND", &mid, &body, &metadata)
                .await;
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
        let _ = with_tenant(&state.db, ing.tenant_id, TxOptions::default(), |c| {
            Box::pin(async move {
                repo::ingest_reaction(c, &tid2, &target, &emoji, &actor)
                    .await
                    .map_err(ApiErr::from)
            })
        })
        .await;
    }

    for key in ["read", "seen"] {
        let read = rec(&event[key]);
        if (!read["watermark"].is_null() || !read["mid"].is_null())
            && let Some(cid) = ing.conversation(state, &sender_id, None, None, None).await
        {
            let wm = iso_from_ms(num(&read["watermark"]));
            let seen = str_field(&read["mid"]);
            let tid2 = ing.tid.clone();
            let _ = with_tenant(&state.db, ing.tenant_id, TxOptions::default(), |c| {
                Box::pin(async move {
                    repo::ingest_read_watermark(c, &tid2, &cid, wm.as_deref(), seen.as_deref())
                        .await
                        .map_err(ApiErr::from)
                })
            })
            .await;
        }
    }

    let delivery = rec(&event["delivery"]);
    let mids = arr(&delivery["mids"]);
    if !mids.is_empty() {
        let tid2 = ing.tid.clone();
        let _ = with_tenant(&state.db, ing.tenant_id, TxOptions::default(), |c| {
            Box::pin(async move {
                for mid in &mids {
                    repo::ingest_status(c, &tid2, &s(mid), "DELIVERED", None)
                        .await
                        .map_err(ApiErr::from)?;
                }
                Ok::<(), ApiErr>(())
            })
        })
        .await;
    } else if num(&delivery["watermark"]) != 0.0
        && let Some(cid) = ing.conversation(state, &sender_id, None, None, None).await
        && let Some(wm) = iso_from_ms(num(&delivery["watermark"]))
    {
        let tid2 = ing.tid.clone();
        let _ = with_tenant(&state.db, ing.tenant_id, TxOptions::default(), |c| {
            Box::pin(async move {
                repo::ingest_delivery_watermark(c, &tid2, &cid, &wm)
                    .await
                    .map_err(ApiErr::from)
            })
        })
        .await;
    }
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
    for entry in arr(&payload["entry"]) {
        let account_id = s(&entry["id"]);
        for event in arr(&entry["messaging"]) {
            handle_meta_event(&state, channel, &account_id, &event, false).await;
        }
        for event in arr(&entry["standby"]) {
            handle_meta_event(&state, channel, &account_id, &event, true).await;
        }
    }
    Json(json!({ "received": true })).into_response()
}

// ── WhatsApp events ─────────────────────────────────────────────────

async fn handle_whatsapp_message(
    state: &Arc<InboxState>,
    ing: &Ingest,
    msg: &Value,
    profile_name: &str,
) {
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
        let _ = with_tenant(&state.db, ing.tenant_id, TxOptions::default(), |c| {
            Box::pin(async move {
                repo::ingest_reaction(c, &tid, &target, &emoji, &actor)
                    .await
                    .map_err(ApiErr::from)
            })
        })
        .await;
        return;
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
        let _ = with_tenant(&state.db, ing.tenant_id, TxOptions::default(), |c| {
            Box::pin(async move {
                repo::ingest_message_edit(c, &tid, &ext, body.as_deref(), deleted)
                    .await
                    .map_err(ApiErr::from)
            })
        })
        .await;
        return;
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
    if let Some(cid) = ing
        .conversation(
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
        )
        .await
    {
        ing.message(state, &cid, "INBOUND", &s(&msg["id"]), &body, &metadata)
            .await;
    }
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
                handle_whatsapp_message(&state, &ing, &msg, &profile_name).await;
            }
            for status in arr(&value["statuses"]) {
                let mapped = match s(&status["status"]).as_str() {
                    "sent" => Some("SENT"),
                    "delivered" => Some("DELIVERED"),
                    "read" => Some("READ"),
                    "played" => Some("PLAYED"),
                    "failed" => Some("FAILED"),
                    _ => None,
                };
                if let Some(mapped) = mapped {
                    let errors = arr(&status["errors"]);
                    let error = errors
                        .first()
                        .and_then(|e| str_field(&e["title"]).or_else(|| str_field(&e["message"])));
                    let (tid, ext) = (ing.tid.clone(), s(&status["id"]));
                    let _ = with_tenant(&state.db, ing.tenant_id, TxOptions::default(), |c| {
                        Box::pin(async move {
                            repo::ingest_status(c, &tid, &ext, mapped, error.as_deref())
                                .await
                                .map_err(ApiErr::from)
                        })
                    })
                    .await;
                }
            }
        }
    }
    Json(json!({ "received": true })).into_response()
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
        if let Some(cid) = ing
            .conversation(&state, &conversation_ext, None, None, None)
            .await
        {
            let seen =
                str_field(&data["message_id"]).or_else(|| str_field(&data["read_message_id"]));
            let wm = iso_from_ms(num(&data["timestamp"]) * 1000.0);
            let tid = ing.tid.clone();
            let _ = with_tenant(&state.db, ing.tenant_id, TxOptions::default(), |c| {
                Box::pin(async move {
                    repo::ingest_read_watermark(c, &tid, &cid, wm.as_deref(), seen.as_deref())
                        .await
                        .map_err(ApiErr::from)
                })
            })
            .await;
        }
        return Json(json!({ "received": true })).into_response();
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
        let _ = with_tenant(&state.db, ing.tenant_id, TxOptions::default(), |c| {
            Box::pin(async move {
                repo::ingest_reaction(c, &tid, &target, &emoji, &actor)
                    .await
                    .map_err(ApiErr::from)
            })
        })
        .await;
        return Json(json!({ "received": true })).into_response();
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
    if let Some(cid) = ing
        .conversation(
            &state,
            &conversation_ext,
            name.as_deref(),
            None,
            profile_picture.as_deref(),
        )
        .await
    {
        let body = if body.is_empty() {
            "[message]".to_string()
        } else {
            body
        };
        ing.message(
            &state,
            &cid,
            "INBOUND",
            &s(&data["message_id"]),
            &body,
            &metadata,
        )
        .await;
    }
    Json(json!({ "received": true })).into_response()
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
