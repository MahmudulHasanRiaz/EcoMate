//! Wave 24: tracking events/context/page-view/identity.
//! Node tracking.controller + capture SQL leaf
//! (tracking-capture-drizzle) + context upsert/merge +
//! url-sanitize + identity-resolution + normalizer hashes +
//! tracking-settings buildConfigSnapshot. Central-auth
//! fb_login_id seam absent = Node no-client null (omitted).
//! PageView inserts directly (Node 5s buffer is perf-only;
//! observable row identical, timing divergence named).
//! Secrets: destination tokens stripped in SQL, GA4 secret
//! presence-only, never returned/logged.
use super::dto::*;
use super::handlers::TrackingState;
use super::repo;
use crate::guard::can_use;
use crate::tenant_middleware::TenantContext;
use axum::extract::Extension;
use axum::http::HeaderMap;
use ecomate_core::error::HttpError;
use ecomate_db::{AccessMode, TxOptions, with_tenant};
use serde_json::{Map, Value, json};
use std::collections::{HashMap, HashSet};
use uuid::Uuid;

pub(super) fn ro() -> TxOptions {
    TxOptions {
        access_mode: AccessMode::ReadOnly,
        ..Default::default()
    }
}
pub(super) fn rw() -> TxOptions {
    TxOptions::default()
}
pub(super) fn held(ctx: &Option<Extension<TenantContext>>) -> HashSet<String> {
    ctx.as_ref()
        .and_then(|Extension(c)| c.record.features.clone())
        .unwrap_or_default()
        .into_iter()
        .collect()
}
pub(super) fn header(headers: &HeaderMap, name: &str) -> String {
    headers
        .get(name)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("")
        .to_string()
}
pub(super) fn client_ip(headers: &HeaderMap) -> String {
    let fwd = header(headers, "x-forwarded-for");
    let first = fwd.split(',').next().unwrap_or("").trim();
    if !first.is_empty() {
        return first.to_string();
    }
    header(headers, "x-real-ip")
}
pub(super) fn validation(messages: Vec<String>) -> ApiError {
    ApiError(HttpError::validation(messages))
}
pub(super) fn req_string(body: &Value, key: &str, errors: &mut Vec<String>) -> String {
    match body.get(key).and_then(Value::as_str) {
        Some(v) if !v.is_empty() => v.to_string(),
        Some(_) => {
            errors.push(format!("{key} should not be empty"));
            String::new()
        }
        None => {
            errors.push(format!("{key} must be a string"));
            String::new()
        }
    }
}
pub(super) fn opt_string(body: &Value, key: &str, errors: &mut Vec<String>) -> Option<String> {
    match body.get(key) {
        None | Some(Value::Null) => None,
        Some(Value::String(v)) => Some(v.clone()),
        Some(_) => {
            errors.push(format!("{key} must be a string"));
            None
        }
    }
}
pub(super) fn opt_object(body: &Value, key: &str, errors: &mut Vec<String>) -> Option<Value> {
    match body.get(key) {
        None | Some(Value::Null) => None,
        Some(v @ Value::Object(_)) => Some(v.clone()),
        Some(_) => {
            errors.push(format!("{key} must be an object"));
            None
        }
    }
}
pub(super) fn sanitize_url(raw: Option<&str>) -> Option<String> {
    let raw = raw?;
    let trimmed: String = raw.trim().chars().take(2048).collect();
    if trimmed.is_empty() {
        return None;
    }
    // Node URL parse: keep scheme/host/path, strip query+hash.
    // Relative/non-URL: drop query+fragment manually.
    if let Some(pos) = trimmed.find("://") {
        let rest = &trimmed[pos + 3..];
        let authority_end = rest.find(['/', '?', '#']).unwrap_or(rest.len());
        let authority = &rest[..authority_end];
        if !authority.is_empty() && !authority.contains(char::is_whitespace) {
            let path = if authority_end < rest.len() && rest.as_bytes()[authority_end] == b'/' {
                let p = &rest[authority_end..];
                p.split(['?', '#']).next().unwrap_or("/")
            } else {
                "/"
            };
            return Some(format!("{}://{}{}", &trimmed[..pos], authority, path));
        }
    }
    let clean = trimmed.split(['?', '#']).next().unwrap_or("");
    if clean.is_empty() {
        None
    } else {
        Some(clean.to_string())
    }
}
pub(super) fn now_iso() -> String {
    time::OffsetDateTime::now_utc()
        .format(&time::format_description::well_known::Rfc3339)
        .unwrap_or_else(|_| "1970-01-01T00:00:00Z".into())
}
const ROTATING: [&str; 9] = [
    "fbp",
    "fbc",
    "gclid",
    "ttclid",
    "_ga",
    "gaClientId",
    "gaSessionId",
    "fbclid",
    "_ttp",
];
pub(super) fn merge_context(existing: Option<&Value>, incoming: &Value) -> Value {
    // existing/incoming: {identifiers,url,referrer}
    let mut identifiers = existing
        .and_then(|e| e["identifiers"].as_object().cloned())
        .unwrap_or_default();
    let now = now_iso();
    if let Some(providers) = incoming["identifiers"].as_object() {
        for (provider, keys) in providers {
            let Some(keys) = keys.as_object() else {
                continue;
            };
            let entry = identifiers
                .entry(provider.clone())
                .or_insert_with(|| json!({}));
            let Some(entry) = entry.as_object_mut() else {
                continue;
            };
            for (key, value) in keys {
                let Some(value) = value.as_str().filter(|v| !v.is_empty()) else {
                    continue;
                };
                match entry.get(key) {
                    None => {
                        entry.insert(
                            key.clone(),
                            json!({"value": value, "firstSeenAt": now, "lastSeenAt": now}),
                        );
                    }
                    Some(prev) if ROTATING.contains(&key.as_str()) && prev["value"] != value => {
                        let first = prev["firstSeenAt"].clone();
                        entry.insert(
                            key.clone(),
                            json!({"value": value, "firstSeenAt": first, "lastSeenAt": now}),
                        );
                    }
                    _ => {}
                }
            }
        }
    }
    let mut out = Map::new();
    out.insert("identifiers".into(), Value::Object(identifiers));
    let url = incoming["url"]
        .as_str()
        .filter(|x| !x.is_empty())
        .or_else(|| existing.and_then(|e| e["url"].as_str()));
    let referrer = incoming["referrer"]
        .as_str()
        .filter(|x| !x.is_empty())
        .or_else(|| existing.and_then(|e| e["referrer"].as_str()));
    if let Some(u) = url {
        out.insert("url".into(), json!(u));
    }
    if let Some(r) = referrer {
        out.insert("referrer".into(), json!(r));
    }
    Value::Object(out)
}
pub(super) async fn upsert_context(
    s: &TrackingState,
    t: Uuid,
    ctx_id: &str,
    input: &Value,
    ip: &str,
    ua: &str,
) {
    // Node service swallows + warns; never fails the caller.
    let sanitized = json!({
        "identifiers": input["identifiers"].clone(),
        "url": sanitize_url(input["url"].as_str()),
        "referrer": sanitize_url(input["referrer"].as_str()),
    });
    let (ctx_id, ip, ua) = (ctx_id.to_string(), ip.to_string(), ua.to_string());
    let result: Result<(), ApiError> = with_tenant(&s.db, t, rw(), |conn| {
        Box::pin(async move {
            let row: Option<(Value, Option<String>, Option<String>)> = sqlx::query_as(
                r#"SELECT identifiers, url, referrer FROM "TrackingContext"
                   WHERE tenant_id = $1::uuid AND "ctxId" = $2 FOR UPDATE"#,
            )
            .bind(t)
            .bind(&ctx_id)
            .fetch_optional(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            let existing = row.map(|(identifiers, url, referrer)| {
                json!({"identifiers": identifiers, "url": url, "referrer": referrer})
            });
            let merged = merge_context(existing.as_ref(), &sanitized);
            let fresh_ip = if ip.trim().is_empty() {
                None
            } else {
                Some(ip.clone())
            };
            let fresh_ua = if ua.trim().is_empty() {
                None
            } else {
                Some(ua.clone())
            };
            // Conditional SET legs mirror Node sets[] exactly via
            // CASE on bound presence flags.
            let out: Vec<(String,)> = sqlx::query_as(
                r#"INSERT INTO "TrackingContext" AS tc
                     (tenant_id, id, "ctxId", "externalId", ip, "userAgent", url, referrer,
                      identifiers, "firstSeenAt", "lastSeenAt", "createdAt", "updatedAt")
                   VALUES ($1::uuid, $2, $3, $4, $5, $6, $7, $8, $9::jsonb,
                     (now() AT TIME ZONE 'UTC'), (now() AT TIME ZONE 'UTC'),
                     (now() AT TIME ZONE 'UTC'), (now() AT TIME ZONE 'UTC'))
                   ON CONFLICT ("ctxId") DO UPDATE SET
                     identifiers = EXCLUDED.identifiers,
                     "lastSeenAt" = (now() AT TIME ZONE 'UTC'),
                     "updatedAt" = (now() AT TIME ZONE 'UTC'),
                     url = CASE WHEN $10 THEN EXCLUDED.url ELSE tc.url END,
                     referrer = CASE WHEN $11 THEN EXCLUDED.referrer ELSE tc.referrer END,
                     ip = CASE WHEN $12 THEN EXCLUDED.ip ELSE tc.ip END,
                     "userAgent" = CASE WHEN $13 THEN EXCLUDED."userAgent" ELSE tc."userAgent" END
                   WHERE tc.tenant_id = $1::uuid RETURNING tc.id"#,
            )
            .bind(t)
            .bind(Uuid::new_v4().to_string())
            .bind(&ctx_id)
            .bind(Uuid::new_v4().to_string())
            .bind(&ip)
            .bind(&ua)
            .bind(merged["url"].as_str())
            .bind(merged["referrer"].as_str())
            .bind(&merged["identifiers"])
            .bind(merged.get("url").is_some())
            .bind(merged.get("referrer").is_some())
            .bind(fresh_ip.is_some())
            .bind(fresh_ua.is_some())
            .fetch_all(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            if out.is_empty() {
                return Err(ApiError(HttpError::internal()));
            }
            Ok::<_, ApiError>(())
        })
    })
    .await;
    if result.is_err() {
        tracing::warn!("tracking context upsert failed");
    }
}
pub(super) async fn settings_map(
    s: &TrackingState,
    t: Uuid,
    keys: &[&str],
) -> HashMap<String, String> {
    let keys: Vec<String> = keys.iter().map(|k| k.to_string()).collect();
    let r: Result<Vec<(String, String)>, ApiError> = with_tenant(&s.db, t, ro(), |conn| {
        Box::pin(async move {
            // Destinations token-stripped; GA4 secret presence-only.
            let rows: Vec<(String, String)> = sqlx::query_as(
                r#"SELECT key,
                     CASE WHEN key = 'tracking_meta_destinations'
                            AND pg_input_is_valid(value, 'jsonb')
                            AND jsonb_typeof(value::jsonb) = 'array'
                          THEN COALESCE((SELECT jsonb_agg(e - 'accessToken')
                                         FROM jsonb_array_elements(value::jsonb) e), '[]'::jsonb)::text
                          WHEN key = 'tracking_ga4_api_secret'
                          THEN (value <> '')::text
                          ELSE value END
                   FROM "SystemSetting" WHERE tenant_id = $1::uuid AND key = ANY($2::text[])"#,
            )
            .bind(t)
            .bind(&keys)
            .fetch_all(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            Ok::<_, ApiError>(rows)
        })
    })
    .await;
    r.map(|rows| rows.into_iter().collect()).unwrap_or_default()
}
pub(super) fn setting(
    map: &HashMap<String, String>,
    key: &str,
    env: Option<&str>,
) -> Option<String> {
    if let Some(v) = map.get(key).filter(|v| !v.is_empty()) {
        return Some(v.clone());
    }
    env.and_then(|e| std::env::var(e).ok())
        .filter(|v| !v.is_empty())
}
pub(super) fn valid_ga4_id(v: Option<&str>) -> bool {
    v.is_some_and(|v| {
        let v = v.trim();
        v.strip_prefix("G-").is_some_and(|s| {
            (4..=20).contains(&s.len()) && s.chars().all(|c| c.is_ascii_alphanumeric())
        })
    })
}
pub(super) async fn config_snapshot(
    s: &TrackingState,
    t: Uuid,
    ctx: &Option<Extension<TenantContext>>,
) -> Value {
    let map = settings_map(
        s,
        t,
        &[
            "tracking_meta_enabled",
            "tracking_tiktok_enabled",
            "tracking_meta_purchase_mode",
            "tracking_meta_validated_status",
            "tracking_tiktok_purchase_mode",
            "tracking_tiktok_validated_status",
            "currency",
            "tracking_meta_destinations",
            "tracking_meta_pixel_id",
            "tracking_success_policy",
            "tracking_ga4_enabled",
            "tracking_ga4_measurement_id",
            "tracking_ga4_api_secret",
            "tracking_ga4_server_events_enabled",
        ],
    )
    .await;
    let get = |k: &str| setting(&map, k, None);
    let meta_mode = get("tracking_meta_purchase_mode").unwrap_or_else(|| "validated".into());
    // capturedDestinationRefs (active destinations, token-free).
    let mut refs: Vec<Value> = Vec::new();
    let raw_dest = get("tracking_meta_destinations");
    let mut normalized_any = false;
    if let Some(raw) = &raw_dest
        && let Ok(Value::Array(items)) = serde_json::from_str::<Value>(raw)
    {
        let mut seen: Vec<String> = Vec::new();
        for item in items {
            let id = item["id"].as_str().unwrap_or("").trim().to_string();
            let valid = !id.is_empty()
                && id.len() <= 64
                && id
                    .chars()
                    .next()
                    .is_some_and(|c| c.is_ascii_lowercase() || c.is_ascii_digit())
                && id
                    .chars()
                    .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '_' || c == '-');
            if !valid || seen.contains(&id) {
                continue;
            }
            seen.push(id.clone());
            normalized_any = true;
            if seen.len() > 10 {
                break;
            }
            let removed = item["removedAt"]
                .as_str()
                .is_some_and(|x| !x.trim().is_empty());
            let enabled = item["enabled"].as_bool().unwrap_or(true);
            if !removed && enabled {
                refs.push(json!({"provider": "meta", "destinationId": id,
                    "pixelId": item["pixelId"].as_str().unwrap_or("").trim(),
                    "purchaseMode": meta_mode}));
            }
        }
    }
    if !normalized_any {
        let legacy =
            setting(&map, "tracking_meta_pixel_id", Some("META_PIXEL_ID")).unwrap_or_default();
        let legacy = legacy.trim();
        if !legacy.is_empty() {
            refs.push(json!({"provider": "meta", "destinationId": "default",
                "pixelId": legacy, "purchaseMode": meta_mode}));
        }
    }
    // GA4 server enabled: browser config + toggle + secret present.
    let held = held(ctx);
    let ga4_browser = can_use(&held, "integration_ga4")
        && ((get("tracking_ga4_enabled").as_deref() == Some("true")
            && valid_ga4_id(get("tracking_ga4_measurement_id").as_deref()))
            || (get("tracking_ga4_enabled").is_none()
                && valid_ga4_id(std::env::var("GA_MEASUREMENT_ID").ok().as_deref())));
    let ga4_secret_present = map.get("tracking_ga4_api_secret").map(String::as_str) == Some("true")
        || std::env::var("GA_API_SECRET").is_ok_and(|v| !v.is_empty());
    let ga4_server = ga4_browser
        && get("tracking_ga4_server_events_enabled").as_deref() == Some("true")
        && ga4_secret_present;
    let mut providers: Vec<&str> = Vec::new();
    if get("tracking_meta_enabled").as_deref() == Some("true")
        && !refs.is_empty()
        && can_use(&held, "integration_meta")
    {
        providers.push("meta");
    }
    if get("tracking_tiktok_enabled").as_deref() == Some("true")
        && can_use(&held, "integration_tiktok")
    {
        providers.push("tiktok");
    }
    if ga4_server {
        providers.push("ga4");
    }
    if std::env::var("GA_ADS_CONVERSION_ID").is_ok_and(|v| !v.is_empty())
        && can_use(&held, "integration_google_ads")
    {
        providers.push("google_ads");
    }
    json!({
        "enabledProviders": providers,
        "destinations": if providers.contains(&"meta") { json!(refs) } else { json!([]) },
        "successPolicy": get("tracking_success_policy").unwrap_or_else(|| "ALL_SENT".into()),
        "normalizerVersion": 2,
        "capturedAt": now_iso(),
        "currency": get("currency").unwrap_or_else(|| "BDT".into()),
        "purchaseModes": {"meta": meta_mode,
            "tiktok": get("tracking_tiktok_purchase_mode").unwrap_or_else(|| "validated".into())},
        "validatedStatuses": {
            "meta": get("tracking_meta_validated_status").unwrap_or_else(|| "Confirmed".into()),
            "tiktok": get("tracking_tiktok_validated_status").unwrap_or_else(|| "Confirmed".into())},
        "ga4ServerEvents": ga4_server,
    })
}
