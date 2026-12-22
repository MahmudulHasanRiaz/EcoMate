//! Own-tracking handlers (Node own-tracking.controller +
//! service): operator settings GET (READ_ROLES) / PATCH
//! (SUPERADMIN only), public browser config (Cache-Control
//! 300), public event relay 202 (per-IP rate limit 30/min,
//! Meta CAPI / TikTok Events / GA4 MP dispatch; failures log
//! platform+status only, never a token/secret/payload — the
//! secret-bearing URLs are never echoed in errors).

use std::time::Duration;

use axum::Json;
use axum::extract::{ConnectInfo, Extension, State};
use axum::http::{HeaderMap, StatusCode, header};
use axum::response::{IntoResponse, Response};
use ecomate_core::error::HttpError;
use ecomate_integrations::seams::AppCipher;
use serde_json::{Value, json};

use super::dto::{self, AdPlatform, OwnConfig, TrackingEvent};
use super::repo;
use crate::console_inbox::dto::{client_ip, rate_assert};
use crate::error::{ApiError, HandlerResult};
use crate::operator::{OperatorContext, READ_ROLES, SUPERADMIN_ONLY, require_roles};
use crate::proxy::encode_component;
use crate::state::PlatformState;

const ENC_PREFIX: &str = "enc:v1:";

/// Decrypt a stored secret (enc:v1 AES-256-GCM); legacy
/// plaintext passes through (next write re-encrypts, Node
/// load()); undecryptable = None, fail closed.
fn decrypt_secret(raw: &str) -> Option<String> {
    let Some(sealed) = raw.strip_prefix(ENC_PREFIX) else {
        return Some(raw.to_string());
    };
    let plain = AppCipher::from_env().ok()?.decrypt(sealed).ok();
    if plain.is_none() {
        tracing::warn!(
            "stored own-tracking/ad secret could not be decrypted; \
             that dispatch leg is disabled until re-entered"
        );
    }
    plain
}

fn encrypt_secret(raw: &str) -> Result<String, ApiError> {
    let cipher = AppCipher::from_env().map_err(|_| {
        ApiError(HttpError::new(
            500,
            "APP_ENCRYPTION_KEY is not set. It protects stored platform secrets at rest, and has no safe default. Generate one with `openssl rand -hex 32` and set it in the environment.",
        ))
    })?;
    cipher
        .encrypt(raw)
        .map(|sealed| format!("{ENC_PREFIX}{sealed}"))
        .map_err(|_| ApiError(HttpError::internal()))
}

struct Loaded {
    cfg: OwnConfig,
    meta: AdPlatform,
    tiktok: AdPlatform,
}

fn loaded(own: &Value, ad: &Value) -> Loaded {
    Loaded {
        cfg: dto::parse_stored(own, decrypt_secret),
        meta: dto::parse_ad_platform(ad, "meta", decrypt_secret),
        tiktok: dto::parse_ad_platform(ad, "tiktok", decrypt_secret),
    }
}

/// Load fail-soft (Node load(): DB unavailable = unconfigured,
/// warn only). Operator reads pass their identity for the tx.
async fn load(state: &PlatformState, op: Option<&OperatorContext>) -> Loaded {
    let result = match op {
        Some(op) => {
            state
                .read(op, "settings.secret.read", |conn| {
                    Box::pin(async move { repo::load_values(conn).await })
                })
                .await
        }
        None => {
            state
                .system_read("settings.secret.read", |conn| {
                    Box::pin(async move { repo::load_values(conn).await })
                })
                .await
        }
    };
    match result {
        Ok((own, ad)) => loaded(&own, &ad),
        Err(e) => {
            tracing::warn!(
                error = ?e.0.message,
                "PlatformSetting.own_tracking unavailable; own tracking stays unconfigured"
            );
            loaded(&Value::Null, &Value::Null)
        }
    }
}

/// GET /api/settings/own-tracking (READ_ROLES).
pub async fn get_settings(
    State(state): State<PlatformState>,
    ctx: Option<Extension<OperatorContext>>,
) -> HandlerResult {
    let op = require_roles(&ctx, &READ_ROLES)?;
    let l = load(&state, Some(&op)).await;
    Ok(Json(dto::public_view(&l.cfg, &l.meta, &l.tiktok)))
}

/// PATCH /api/settings/own-tracking (SUPERADMIN only, Node
/// controller). Partial update in one audit-mandatory write tx.
pub async fn update_settings(
    State(state): State<PlatformState>,
    ctx: Option<Extension<OperatorContext>>,
    Json(body): Json<Value>,
) -> HandlerResult {
    let op = require_roles(&ctx, &SUPERADMIN_ONLY)?;
    let out = state
        .write(&op, "settings.secret.write", |conn| {
            Box::pin(async move {
                let (own, ad) = repo::load_values(conn).await?;
                let mut l = loaded(&own, &ad);
                dto::apply_update(&mut l.cfg, &body)?;
                let stored = dto::stored_value(&l.cfg, encrypt_secret)?;
                repo::upsert_own(conn, &stored).await?;
                Ok::<_, ApiError>(dto::public_view(&l.cfg, &l.meta, &l.tiktok))
            })
        })
        .await?;
    Ok(Json(out))
}

/// GET /api/public/tracking-config (browser-safe ids only).
pub async fn public_config(State(state): State<PlatformState>) -> Response {
    let l = load(&state, None).await;
    (
        StatusCode::OK,
        [(header::CACHE_CONTROL, "public, max-age=300")],
        Json(dto::browser_config(&l.cfg, &l.meta, &l.tiktok)),
    )
        .into_response()
}

/// POST /api/public/tracking-event (202): rate limit, validate,
/// dispatch server copies; unconfigured legs are no-ops and
/// dispatch failures never surface (Node dispatch contract).
pub async fn public_event(
    State(state): State<PlatformState>,
    headers: HeaderMap,
    peer: Option<Extension<ConnectInfo<std::net::SocketAddr>>>,
    Json(body): Json<Value>,
) -> Result<Response, ApiError> {
    let ip = client_ip(
        peer.map(|Extension(ConnectInfo(addr))| addr.ip()),
        headers.get("x-forwarded-for").and_then(|v| v.to_str().ok()),
    );
    rate_assert(
        &format!("own-tracking:ip:{ip}"),
        30,
        60_000,
        "Too many requests. Please try again later.",
    )?;
    let event = dto::parse_event(&body)?;
    let user_agent = headers
        .get(header::USER_AGENT)
        .and_then(|v| v.to_str().ok())
        .map(str::to_string);
    let ip = (ip != "unknown").then_some(ip);
    let l = load(&state, None).await;
    let dispatched = dispatch(&l, &event, ip.as_deref(), user_agent.as_deref()).await;
    Ok((
        StatusCode::ACCEPTED,
        Json(json!({"dispatched": dispatched})),
    )
        .into_response())
}

async fn dispatch(
    l: &Loaded,
    event: &TrackingEvent,
    ip: Option<&str>,
    user_agent: Option<&str>,
) -> Vec<&'static str> {
    // EVENT_MAP: CompleteRegistration -> same name meta/tiktok,
    // GA4 sign_up. Allowlist enforced in parse_event. Node runs
    // Promise.allSettled; sequential here (<=3 legs, 10s timeout
    // each) with the same outcome accounting.
    let mut dispatched = Vec::new();
    if l.meta.enabled
        && !l.meta.pixel_id.is_empty()
        && let Some(token) = &l.meta.access_token
    {
        match send_meta(event, &l.meta.pixel_id, token, ip, user_agent).await {
            Ok(()) => dispatched.push("meta"),
            Err(message) => {
                tracing::warn!(platform = "meta", "Own-tracking dispatch failed: {message}");
            }
        }
    }
    if l.tiktok.enabled
        && !l.tiktok.pixel_id.is_empty()
        && let Some(token) = &l.tiktok.access_token
    {
        match send_tiktok(event, &l.tiktok.pixel_id, token, ip, user_agent).await {
            Ok(()) => dispatched.push("tiktok"),
            Err(message) => {
                tracing::warn!(
                    platform = "tiktok",
                    "Own-tracking dispatch failed: {message}"
                );
            }
        }
    }
    if l.cfg.ga4_enabled
        && !l.cfg.ga4_measurement_id.is_empty()
        && l.cfg.ga4_api_secret.is_some()
        && event.ga4_client_id.is_some()
        && !event.ga4_browser_fired
    {
        match send_ga4(&l.cfg, event).await {
            Ok(()) => dispatched.push("ga4"),
            Err(message) => {
                tracing::warn!(platform = "ga4", "Own-tracking dispatch failed: {message}");
            }
        }
    }
    dispatched
}

/// POST JSON, returning (status, parsed body). Transport errors
/// map to a category only — reqwest errors embed the URL, which
/// carries secrets on the Meta/GA4 legs, so they are never
/// formatted into a message or log.
async fn post_json(
    url: &str,
    headers: &[(&str, &str)],
    body: &Value,
) -> Result<(u16, Value), String> {
    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(10))
        .build()
        .map_err(|_| "client build failed".to_string())?;
    let mut req = client.post(url).header("content-type", "application/json");
    for (name, value) in headers {
        req = req.header(*name, *value);
    }
    let resp = req.body(body.to_string()).send().await.map_err(|e| {
        if e.is_timeout() {
            "timeout".to_string()
        } else if e.is_connect() {
            "connect failed".to_string()
        } else {
            "request failed".to_string()
        }
    })?;
    let status = resp.status().as_u16();
    let text = resp.text().await.unwrap_or_default();
    Ok((status, serde_json::from_str(&text).unwrap_or(Value::Null)))
}

fn now_secs() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0)
}

async fn send_meta(
    event: &TrackingEvent,
    pixel_id: &str,
    access_token: &str,
    ip: Option<&str>,
    user_agent: Option<&str>,
) -> Result<(), String> {
    let mut user_data = json!({});
    if let Some(email) = &event.email
        && email.contains('@')
    {
        user_data["em"] = json!([dto::sha256_hex(
            email.trim().to_ascii_lowercase().as_bytes()
        )]);
    }
    if let Some(v) = &event.fbp {
        user_data["fbp"] = json!(v);
    }
    if let Some(v) = &event.fbc {
        user_data["fbc"] = json!(v);
    }
    if let Some(v) = ip {
        user_data["client_ip_address"] = json!(v);
    }
    if let Some(v) = user_agent {
        user_data["client_user_agent"] = json!(v);
    }
    let mut ev = json!({
        "event_name": "CompleteRegistration",
        "event_time": now_secs(),
        "event_id": event.event_id,
        "action_source": "website",
        "user_data": user_data,
    });
    if let Some(url) = &event.event_source_url {
        ev["event_source_url"] = json!(url);
    }
    let url = format!(
        "https://graph.facebook.com/v21.0/{}/events?access_token={}",
        encode_component(pixel_id),
        encode_component(access_token)
    );
    let (status, _) = post_json(&url, &[], &json!({"data": [ev]})).await?;
    if !(200..300).contains(&status) {
        return Err(format!("Meta CAPI {status}"));
    }
    Ok(())
}

async fn send_tiktok(
    event: &TrackingEvent,
    pixel_id: &str,
    access_token: &str,
    ip: Option<&str>,
    user_agent: Option<&str>,
) -> Result<(), String> {
    let mut user = json!({});
    if let Some(email) = &event.email
        && email.contains('@')
    {
        user["email"] = json!(dto::sha256_hex(
            email.trim().to_ascii_lowercase().as_bytes()
        ));
    }
    if let Some(v) = &event.ttclid {
        user["ttclid"] = json!(v);
    }
    if let Some(v) = &event.ttp {
        user["ttp"] = json!(v);
    }
    if let Some(v) = ip {
        user["ip"] = json!(v);
    }
    if let Some(v) = user_agent {
        user["user_agent"] = json!(v);
    }
    let mut data = json!({
        "event": "CompleteRegistration",
        "event_time": now_secs(),
        "event_id": event.event_id,
        "user": user,
    });
    if let Some(url) = &event.event_source_url {
        data["page"] = json!({"url": url});
    }
    let body = json!({
        "event_source": "web",
        "event_source_id": pixel_id,
        "data": [data],
    });
    let (status, payload) = post_json(
        "https://business-api.tiktok.com/open_api/v1.3/event/track/",
        &[("Access-Token", access_token)],
        &body,
    )
    .await?;
    if !(200..300).contains(&status) || payload["code"].as_i64() != Some(0) {
        return Err(format!("TikTok Events API {status}"));
    }
    Ok(())
}

async fn send_ga4(cfg: &OwnConfig, event: &TrackingEvent) -> Result<(), String> {
    let secret = cfg.ga4_api_secret.as_deref().unwrap_or_default();
    let url = format!(
        "https://www.google-analytics.com/mp/collect?measurement_id={}&api_secret={}",
        encode_component(&cfg.ga4_measurement_id),
        encode_component(secret)
    );
    let body = json!({
        "client_id": event.ga4_client_id,
        "events": [{"name": "sign_up", "params": {"method": "signup"}}],
    });
    let (status, _) = post_json(&url, &[], &body).await?;
    if !(200..300).contains(&status) {
        return Err(format!("GA4 MP {status}"));
    }
    Ok(())
}
