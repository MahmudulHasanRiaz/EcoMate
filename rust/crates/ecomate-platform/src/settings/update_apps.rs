//! PATCH merge for secret/app sections (sms-gateway, oauth,
//! shopify, inbox, marketing, ad-tracking) — split from
//! update.rs. Same omit-keep / empty-clears semantics.

use serde_json::{Map, Value, json};

use super::dto::{
    AD_PLATFORMS, LEAD_STATUSES, OAUTH_PROVIDERS, SMS_PROVIDERS, as_bool, as_string, bad,
    is_graph_version, is_https_url, is_login_customer_id, is_public_https_url, js_len, obj,
    opt_bool, opt_string,
};
use super::update::{cur, enabled_of, pick, section_body};
use super::value::Rows;
use crate::error::ApiError;

pub fn update_sms_gateway(rows: &Rows, body: &Map<String, Value>) -> Result<Value, ApiError> {
    let current = cur(rows, "sms_gateway");
    let provider: Value = match body.get("provider") {
        None => current
            .and_then(|m| m.get("provider"))
            .cloned()
            .unwrap_or(Value::Null),
        Some(Value::Null) => Value::Null,
        Some(Value::String(p)) if SMS_PROVIDERS.contains(&p.as_str()) => json!(p),
        Some(_) => {
            return Err(bad(format!(
                "provider must be one of {}",
                SMS_PROVIDERS.join(", ")
            )));
        }
    };
    let api_key = pick(body, "apiKey", current.and_then(|m| m.get("apiKey")), 512)?;
    let username = pick(
        body,
        "username",
        current.and_then(|m| m.get("username")),
        255,
    )?;
    let sender = pick(
        body,
        "senderId",
        current.and_then(|m| m.get("senderId")),
        64,
    )?;
    let endpoint = pick(
        body,
        "endpoint",
        current.and_then(|m| m.get("endpoint")),
        500,
    )?;
    if let Some(e) = endpoint.as_str()
        && !is_public_https_url(e)
    {
        return Err(bad(
            "endpoint must be an https URL on a public host (no http, localhost, or private addresses)",
        ));
    }
    Ok(json!({
        "provider": provider, "apiKey": api_key, "username": username,
        "senderId": sender, "endpoint": endpoint,
    }))
}

fn oauth_like(
    patch: Option<&Map<String, Value>>,
    prev: Option<&Map<String, Value>>,
    label: &str,
) -> Result<Value, ApiError> {
    let empty = Map::new();
    let p = patch.unwrap_or(&empty);
    let client_id = pick(p, "clientId", prev.and_then(|m| m.get("clientId")), 512)
        .map_err(|_| bad(format!("{label} clientId must be at most 512 characters")))?;
    let client_secret = pick(
        p,
        "clientSecret",
        prev.and_then(|m| m.get("clientSecret")),
        512,
    )
    .map_err(|_| {
        bad(format!(
            "{label} clientSecret must be at most 512 characters"
        ))
    })?;
    Ok(json!({
        "enabled": enabled_of(patch, prev)?,
        "clientId": client_id, "clientSecret": client_secret,
    }))
}

pub fn update_oauth(rows: &Rows, body: &Map<String, Value>) -> Result<Value, ApiError> {
    let mut next = Map::new();
    for provider in OAUTH_PROVIDERS {
        let patch = section_body(body, provider)?;
        let prev = obj(cur(rows, "oauth").and_then(|m| m.get(provider)));
        next.insert(provider.into(), oauth_like(patch, prev, provider)?);
    }
    Ok(Value::Object(next))
}

pub fn update_shopify(rows: &Rows, body: &Map<String, Value>) -> Result<Value, ApiError> {
    oauth_like(Some(body), cur(rows, "shopify_oauth"), "shopify")
}

/// Validate a candidate inbox row (Node validateInboxChannelApps).
fn validate_inbox(next: &Value) -> Result<(), ApiError> {
    let mut rows = Rows::new();
    rows.insert("inbox_channel_apps".into(), next.clone());
    let meta = obj(next.get("meta"));
    let graph = as_string(meta.and_then(|m| m.get("graphVersion")));
    if !graph.trim().is_empty() && !is_graph_version(graph) {
        return Err(bad("meta graphVersion must look like v21.0"));
    }
    let tt = obj(next.get("tiktok"));
    let auth_url = as_string(tt.and_then(|m| m.get("authUrl")));
    if !auth_url.trim().is_empty() && !is_https_url(auth_url) {
        return Err(bad("tiktok authUrl must be an https URL"));
    }
    for (label, value) in [
        ("meta appSecret", meta.and_then(|m| m.get("appSecret"))),
        ("meta verifyToken", meta.and_then(|m| m.get("verifyToken"))),
        (
            "tiktok clientSecret",
            tt.and_then(|m| m.get("clientSecret")),
        ),
    ] {
        let v = as_string(value);
        if !v.trim().is_empty() && js_len(v.trim()) < 8 {
            return Err(bad(format!("{label} must be at least 8 characters")));
        }
    }
    let channels = super::apps::inbox_channels(&rows);
    let wa = obj(next.get("whatsapp"));
    for (label, enabled, channel) in [
        (
            "Meta",
            as_bool(meta.and_then(|m| m.get("enabled")), false),
            "messenger",
        ),
        (
            "WhatsApp",
            as_bool(wa.and_then(|m| m.get("enabled")), false),
            "whatsapp",
        ),
        (
            "TikTok",
            as_bool(tt.and_then(|m| m.get("enabled")), false),
            "tiktok",
        ),
    ] {
        if enabled && channels[channel]["configured"] != json!(true) {
            let missing: Vec<String> = channels[channel]["missing"]
                .as_array()
                .map(|a| {
                    a.iter()
                        .filter_map(|v| v.as_str().map(str::to_string))
                        .collect()
                })
                .unwrap_or_default();
            return Err(bad(format!(
                "{label} is enabled but incomplete: {}",
                missing.join(", ")
            )));
        }
    }
    Ok(())
}

pub fn update_inbox(rows: &Rows, body: &Map<String, Value>) -> Result<Value, ApiError> {
    let stored = cur(rows, "inbox_channel_apps");
    let prev = |section: &str| obj(stored.and_then(|m| m.get(section)));
    let meta_patch = section_body(body, "meta")?;
    let wa_patch = section_body(body, "whatsapp")?;
    let tt_patch = section_body(body, "tiktok")?;
    let empty = Map::new();
    let (mp, wp, tp) = (
        meta_patch.unwrap_or(&empty),
        wa_patch.unwrap_or(&empty),
        tt_patch.unwrap_or(&empty),
    );
    let next = json!({
        "meta": {
            "enabled": enabled_of(meta_patch, prev("meta"))?,
            "appId": pick(mp, "appId", prev("meta").and_then(|m| m.get("appId")), 512)?,
            "appSecret": pick(mp, "appSecret", prev("meta").and_then(|m| m.get("appSecret")), 512)?,
            "configId": pick(mp, "configId", prev("meta").and_then(|m| m.get("configId")), 512)?,
            "verifyToken": pick(mp, "verifyToken", prev("meta").and_then(|m| m.get("verifyToken")), 512)?,
            "graphVersion": pick(mp, "graphVersion", prev("meta").and_then(|m| m.get("graphVersion")), 32)?,
        },
        "whatsapp": {
            "enabled": enabled_of(wa_patch, prev("whatsapp"))?,
            "configId": pick(wp, "configId", prev("whatsapp").and_then(|m| m.get("configId")), 512)?,
        },
        "tiktok": {
            "enabled": enabled_of(tt_patch, prev("tiktok"))?,
            "clientId": pick(tp, "clientId", prev("tiktok").and_then(|m| m.get("clientId")), 512)?,
            "clientSecret": pick(tp, "clientSecret", prev("tiktok").and_then(|m| m.get("clientSecret")), 512)?,
            "authUrl": pick(tp, "authUrl", prev("tiktok").and_then(|m| m.get("authUrl")), 2048)?,
        },
    });
    validate_inbox(&next)?;
    Ok(next)
}

fn validate_marketing(next: &Value) -> Result<(), ApiError> {
    let root = obj(Some(next));
    let google = obj(root.and_then(|m| m.get("google")));
    let login = as_string(google.and_then(|m| m.get("loginCustomerId")));
    if !login.trim().is_empty() && !is_login_customer_id(login) {
        return Err(bad("google loginCustomerId must look like 123-456-7890"));
    }
    let meta = obj(root.and_then(|m| m.get("meta")));
    let tt = obj(root.and_then(|m| m.get("tiktok")));
    for (label, value) in [
        ("meta appSecret", meta.and_then(|m| m.get("appSecret"))),
        (
            "google clientSecret",
            google.and_then(|m| m.get("clientSecret")),
        ),
        (
            "google developerToken",
            google.and_then(|m| m.get("developerToken")),
        ),
        ("tiktok appSecret", tt.and_then(|m| m.get("appSecret"))),
    ] {
        let v = as_string(value);
        if !v.trim().is_empty() && js_len(v.trim()) < 8 {
            return Err(bad(format!("{label} must be at least 8 characters")));
        }
    }
    let mut rows = Rows::new();
    rows.insert("marketing_attribution_apps".into(), next.clone());
    let view = super::apps::marketing_public(&rows, &|_| None);
    for provider in ["meta", "google", "tiktok"] {
        let cfg = obj(root.and_then(|m| m.get(provider)));
        if as_bool(cfg.and_then(|m| m.get("enabled")), false)
            && view[provider]["configured"] != json!(true)
        {
            let missing: Vec<String> = view[provider]["missing"]
                .as_array()
                .map(|a| {
                    a.iter()
                        .filter_map(|v| v.as_str().map(str::to_string))
                        .collect()
                })
                .unwrap_or_default();
            return Err(bad(format!(
                "{provider} is enabled but incomplete: {}",
                missing.join(", ")
            )));
        }
    }
    Ok(())
}

pub fn update_marketing(rows: &Rows, body: &Map<String, Value>) -> Result<Value, ApiError> {
    let stored = cur(rows, "marketing_attribution_apps");
    let prev = |section: &str| obj(stored.and_then(|m| m.get(section)));
    let empty = Map::new();
    let meta_patch = section_body(body, "meta")?;
    let google_patch = section_body(body, "google")?;
    let tt_patch = section_body(body, "tiktok")?;
    let (mp, gp, tp) = (
        meta_patch.unwrap_or(&empty),
        google_patch.unwrap_or(&empty),
        tt_patch.unwrap_or(&empty),
    );
    let next = json!({
        "meta": {
            "enabled": enabled_of(meta_patch, prev("meta"))?,
            "appId": pick(mp, "appId", prev("meta").and_then(|m| m.get("appId")), 512)?,
            "appSecret": pick(mp, "appSecret", prev("meta").and_then(|m| m.get("appSecret")), 512)?,
        },
        "google": {
            "enabled": enabled_of(google_patch, prev("google"))?,
            "clientId": pick(gp, "clientId", prev("google").and_then(|m| m.get("clientId")), 512)?,
            "clientSecret": pick(gp, "clientSecret", prev("google").and_then(|m| m.get("clientSecret")), 512)?,
            "developerToken": pick(gp, "developerToken", prev("google").and_then(|m| m.get("developerToken")), 512)?,
            "loginCustomerId": pick(gp, "loginCustomerId", prev("google").and_then(|m| m.get("loginCustomerId")), 32)?,
        },
        "tiktok": {
            "enabled": enabled_of(tt_patch, prev("tiktok"))?,
            "appId": pick(tp, "appId", prev("tiktok").and_then(|m| m.get("appId")), 512)?,
            "appSecret": pick(tp, "appSecret", prev("tiktok").and_then(|m| m.get("appSecret")), 512)?,
        },
    });
    validate_marketing(&next)?;
    Ok(next)
}

/// PATCH ad-tracking/:platform — returns the whole ad_tracking row.
pub fn update_ad_tracking(
    rows: &Rows,
    platform: &str,
    body: &Map<String, Value>,
) -> Result<Value, ApiError> {
    let Some((_, default_event)) = AD_PLATFORMS.iter().find(|(p, _)| *p == platform) else {
        return Err(bad(format!("Unknown ad platform: {platform}")));
    };
    // Current internal row for every platform (defaults merged,
    // decrypted token kept in memory for re-encryption).
    let mut stored = Map::new();
    for (p, event) in AD_PLATFORMS {
        let cfg = obj(cur(rows, "ad_tracking").and_then(|m| m.get(p)));
        let view = super::apps::ad_platform_public(rows, p);
        let mut entry = json!({
            "pixelId": view["pixelId"],
            "mode": view["mode"],
            "triggerStatus": view["triggerStatus"],
            "eventName": view["eventName"],
            "enabled": view["enabled"],
        });
        let _ = event;
        let token = as_string(cfg.and_then(|m| m.get("accessToken")));
        if !token.is_empty() {
            entry["accessToken"] = json!(token);
        }
        stored.insert(p.into(), entry);
    }
    let current = obj(stored.get(platform)).cloned().unwrap_or_default();
    let pixel = opt_string(body, "pixelId", 100)?
        .unwrap_or_else(|| as_string(current.get("pixelId")).to_string())
        .trim()
        .to_string();
    if js_len(&pixel) > 100 {
        return Err(bad("pixelId must be at most 100 characters"));
    }
    let token = match opt_string(body, "accessToken", 500)? {
        Some(t) => {
            let t = t.trim();
            (!t.is_empty()).then(|| t.to_string())
        }
        None => {
            let kept = as_string(current.get("accessToken"));
            (!kept.is_empty()).then(|| kept.to_string())
        }
    };
    if token.as_deref().is_some_and(|t| js_len(t) > 500) {
        return Err(bad("accessToken must be at most 500 characters"));
    }
    let mode = match opt_string(body, "mode", 16)? {
        Some(m) if m == "instant" || m == "validated" => m,
        Some(_) => return Err(bad("mode must be 'instant' or 'validated'")),
        None => as_string(current.get("mode")).to_string(),
    };
    let trigger = match opt_string(body, "triggerStatus", 32)? {
        Some(t) if LEAD_STATUSES.contains(&t.as_str()) => t,
        Some(_) => {
            return Err(bad(format!(
                "triggerStatus must be a lead status ({})",
                LEAD_STATUSES.join(", ")
            )));
        }
        None => as_string(current.get("triggerStatus")).to_string(),
    };
    let event_name = match opt_string(body, "eventName", 100)? {
        Some(e) => {
            let e = e.trim();
            if e.is_empty() {
                default_event.to_string()
            } else {
                e.to_string()
            }
        }
        None => as_string(current.get("eventName")).to_string(),
    };
    if js_len(&event_name) > 100 {
        return Err(bad("eventName must be at most 100 characters"));
    }
    let enabled =
        opt_bool(body, "enabled")?.unwrap_or_else(|| as_bool(current.get("enabled"), true));
    let mut entry = json!({
        "pixelId": pixel, "mode": mode, "triggerStatus": trigger,
        "eventName": event_name, "enabled": enabled,
    });
    if let Some(t) = token {
        entry["accessToken"] = json!(t);
    }
    stored.insert(platform.into(), entry);
    Ok(Value::Object(stored))
}
