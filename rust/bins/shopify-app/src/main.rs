// Parity port: nested conditionals mirror Node route guards 1:1.
#![allow(
    clippy::collapsible_if,
    clippy::needless_borrow,
    clippy::manual_unwrap_or,
    clippy::manual_is_multiple_of,
    clippy::too_many_arguments,
    clippy::doc_lazy_continuation,
    clippy::inconsistent_digit_grouping
)]
// EcoMate Shopify app server — Rust (axum) port of apps/shopify-app/app/server.mjs.
// Shopify protocol (OAuth, session tokens, webhook HMAC, app proxy, expiring
// offline tokens + refresh, Admin GraphQL) via shopify_api crate; EcoMate
// domain logic in auth_registry/domain/commerce modules. Extensions
// (checkout/theme/pixel JS+Liquid) stay Shopify-mandated client code.
#[allow(dead_code)]
mod auth_registry;
#[allow(dead_code)]
mod commerce;
#[allow(dead_code)]
mod domain;

use auth_registry::*;
use axum::Router;
use axum::body::Bytes;
use axum::extract::State;
use axum::http::{HeaderMap, Method, StatusCode, Uri, header};
use axum::response::{IntoResponse, Response};
use axum::routing::any;
use serde_json::{Map, Value, json};
use std::collections::{HashMap, HashSet};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

const CONFIG_TTL: Duration = Duration::from_secs(300);
const MAX_BODY: usize = 1_000_000;

#[derive(Clone)]
struct Env {
    api_key: String,
    api_secret: String,
    app_url: String,
    server_events_mode: Option<String>,
    raw: Value,
}
impl Env {
    fn from_process() -> Self {
        let get = |k: &str| std::env::var(k).unwrap_or_default();
        let mut raw = Map::new();
        for k in [
            "FAIL_CLOSED",
            "COD_MODE",
            "TRACKING_ENABLED",
            "TRACKING_BUILTIN_OFF_CONFIRMED",
        ] {
            if let Ok(v) = std::env::var(k) {
                raw.insert(k.to_string(), Value::String(v));
            }
        }
        Self {
            api_key: get("SHOPIFY_API_KEY"),
            api_secret: get("SHOPIFY_API_SECRET"),
            app_url: get("APP_URL").trim_end_matches('/').to_string(),
            server_events_mode: std::env::var("SERVER_EVENTS_MODE").ok(),
            raw: Value::Object(raw),
        }
    }
}

struct Inner {
    registry: ShopRegistry,
    config_cache: HashMap<String, (Instant, Value)>,
    cod_ip: commerce::RateLimiter,
    cod_phone: commerce::RateLimiter,
    cod_lead: commerce::RateLimiter,
    track_ip: commerce::RateLimiter,
    track_phone: commerce::RateLimiter,
    idempotency: commerce::IdempotencyStore,
}
#[derive(Clone)]
struct App {
    env: Env,
    auth: Arc<ShopifyAppAuth>,
    http: reqwest::Client,
    inner: Arc<Mutex<Inner>>,
}

fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}
fn ts() -> String {
    now_ms().to_string()
}
fn s(v: Option<&Value>) -> String {
    match v {
        Some(Value::String(x)) => x.clone(),
        Some(Value::Number(n)) => n.to_string(),
        Some(Value::Bool(b)) => b.to_string(),
        _ => String::new(),
    }
}
fn truthy(v: Option<&Value>) -> bool {
    matches!(v, Some(Value::Bool(true)))
        || matches!(v, Some(Value::String(x)) if !x.is_empty())
        || matches!(v, Some(Value::Number(n)) if n.as_f64().is_some_and(|f| f != 0.0))
}

fn json_resp(status: u16, body: Value, cors: bool, extra: &[(&str, String)]) -> Response {
    let mut b = Response::builder()
        .status(StatusCode::from_u16(status).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR))
        .header(header::CONTENT_TYPE, "application/json");
    if cors {
        b = b
            .header("access-control-allow-origin", "*")
            .header("access-control-allow-methods", "GET, POST, OPTIONS")
            .header(
                "access-control-allow-headers",
                "content-type, idempotency-key",
            );
    }
    for (k, v) in extra {
        b = b.header(*k, v);
    }
    b.body(axum::body::Body::from(body.to_string()))
        .unwrap_or_else(|_| StatusCode::INTERNAL_SERVER_ERROR.into_response())
}
fn err_resp(status: u16, msg: &str) -> Response {
    json_resp(status, json!({ "error": msg }), true, &[])
}

fn headers_vec(h: &HeaderMap) -> Vec<(String, String)> {
    h.iter()
        .map(|(k, v)| {
            (
                k.as_str().to_string(),
                v.to_str().unwrap_or_default().to_string(),
            )
        })
        .collect()
}
fn header_get<'a>(h: &'a HeaderMap, name: &str) -> Option<&'a str> {
    h.get(name).and_then(|v| v.to_str().ok())
}
fn query_pairs(uri: &Uri) -> Vec<(String, String)> {
    uri.query()
        .unwrap_or_default()
        .split('&')
        .filter(|p| !p.is_empty())
        .map(|p| match p.split_once('=') {
            Some((k, v)) => (pct_decode(k), pct_decode(v)),
            None => (pct_decode(p), String::new()),
        })
        .collect()
}
fn pct_decode(x: &str) -> String {
    let bytes = x.replace('+', " ").into_bytes();
    let mut out = Vec::new();
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%'
            && i + 2 < bytes.len()
            && let Ok(n) = u8::from_str_radix(&String::from_utf8_lossy(&bytes[i + 1..i + 3]), 16)
        {
            out.push(n);
            i += 3;
        } else {
            out.push(bytes[i]);
            i += 1;
        }
    }
    String::from_utf8_lossy(&out).into_owned()
}
fn qget(pairs: &[(String, String)], k: &str) -> Option<String> {
    pairs.iter().find(|(a, _)| a == k).map(|(_, v)| v.clone())
}

impl App {
    fn entry(&self, shop: &str) -> Option<Value> {
        self.inner.lock().ok()?.registry.get(shop)
    }
    fn settings_of(&self, entry: &Value) -> Value {
        normalize_settings(entry.get("settings").unwrap_or(&Value::Null), &self.env.raw)
    }
    fn bridge(&self, entry: &Value) -> Option<BridgeClient> {
        let e = entry.get("ecomate")?;
        BridgeClient::new(
            e.get("baseUrl")?.as_str()?,
            e.get("storeId")?.as_str()?,
            e.get("secret")?.as_str()?,
        )
        .ok()
    }
    async fn run_spec(&self, spec: &RequestSpec) -> Result<Value, String> {
        let mut req = if spec.method == "POST" {
            self.http.post(&spec.url)
        } else {
            self.http.get(&spec.url)
        };
        for (k, v) in &spec.headers {
            req = req.header(k, v);
        }
        if let Some(body) = &spec.body {
            req = req.body(body.clone());
        }
        let resp = req.send().await.map_err(|e| e.to_string())?;
        let status = resp.status();
        let text = resp.text().await.map_err(|e| e.to_string())?;
        if !status.is_success() {
            return Err(format!("bridge HTTP {status}: {text}"));
        }
        serde_json::from_str(&text).map_err(|e| e.to_string())
    }
    async fn get_config(&self, entry: &Value, force: bool) -> Result<Value, String> {
        let shop = s(entry.get("shop"));
        if !force
            && let Ok(inner) = self.inner.lock()
            && let Some((at, cfg)) = inner.config_cache.get(&shop)
            && at.elapsed() < CONFIG_TTL
        {
            return Ok(cfg.clone());
        }
        let bridge = self.bridge(entry).ok_or("shop not linked")?;
        let raw = self.run_spec(&bridge.config(&ts())).await?;
        let config = domain::normalize_bridge_config(&raw);
        if let Ok(mut inner) = self.inner.lock() {
            inner
                .config_cache
                .insert(shop, (Instant::now(), config.clone()));
        }
        Ok(config)
    }
    fn client_for(&self, entry: &Value) -> Option<Shopify> {
        let shop = s(entry.get("shop"));
        let domain = ShopDomain::new(&shop).ok()?;
        let token = entry
            .get("token")
            .and_then(token_data_from_value)
            .or_else(|| entry.get("accessToken")?.as_str().map(TokenData::new))?;
        // TokenStore: refreshed expiring tokens persist back to registry.
        let app = self.clone();
        let shop_name = shop.clone();
        self.auth
            .app()
            .builder(&domain)
            .auth(if token.refresh_token.is_some() {
                shopify_api::Auth::expiring_token(&self.env.api_key, &self.env.api_secret, token)
            } else {
                shopify_api::Auth::token(token)
            })
            .token_store(RegistryTokenStore {
                app,
                shop: shop_name,
            })
            .api_version(shopify_api::ApiVersion::new(API_VERSION).ok()?)
            .build()
            .ok()
    }
    async fn graphql(&self, entry: &Value, query: &str, vars: Value) -> Result<Value, String> {
        let client = self.client_for(entry).ok_or("no Shopify access token")?;
        admin_graphql(&client, query, vars)
            .await
            .map_err(|e| e.to_string())
    }
    async fn sync_shop(&self, entry: &Value) -> Result<Value, String> {
        let settings = self.settings_of(entry);
        let config = self.get_config(entry, true).await?;
        let shop = s(entry.get("shop"));
        let pixel_json = domain::pixel_settings(
            &config,
            &json!({ "appServerUrl": self.env.app_url, "shop": shop, "settings": settings }),
        );
        let current = self.graphql(entry, WEB_PIXEL_QUERY, json!({})).await?;
        let (mutation, vars, _) = web_pixel_sync_mutation(&current, &Value::String(pixel_json));
        let pixel = self.graphql(entry, &mutation, vars).await?;
        let web_pixel_id = pixel
            .pointer("/webPixelCreate/webPixel/id")
            .or_else(|| pixel.pointer("/webPixelUpdate/webPixel/id"))
            .cloned()
            .unwrap_or(Value::Null);
        for (key, obj) in [
            ("guards", domain::function_config(&config, Some(&settings))),
            (
                "thank_you",
                domain::thank_you_metafield_config(Some(&config), Some(&settings)),
            ),
        ] {
            let shop_id = self.graphql(entry, SHOP_ID_QUERY, json!({})).await?;
            let owner = s(shop_id.pointer("/shop/id"));
            let vars = shop_metafield_variables(&owner, "ecomate", key, &obj);
            self.graphql(entry, METAFIELDS_SET_MUTATION, vars).await?;
        }
        if let Ok(mut inner) = self.inner.lock() {
            let _ = inner.registry.update(
                &shop,
                &json!({ "lastSyncAt": now_iso8601() }),
                &now_iso8601(),
            );
        }
        Ok(json!({
            "config": config,
            "pixel": { "webPixelId": web_pixel_id },
            "phoneBlocklist": domain::phone_blocklist_status(Some(&config), None),
        }))
    }
    async fn cod_config_for(&self, entry: &Value) -> (Value, bool) {
        let settings = self.settings_of(entry);
        let mode = settings.get("codMode").cloned().unwrap_or(json!("both"));
        let fail_closed = settings.get("failMode").and_then(Value::as_str) == Some("closed");
        match self.get_config(entry, false).await {
            Ok(mut config) => {
                let cod = config.get("cod").cloned().unwrap_or_else(|| json!({}));
                let mut merged = cod.as_object().cloned().unwrap_or_default();
                merged.insert("mode".into(), mode);
                merged.insert("failClosed".into(), json!(fail_closed));
                config["cod"] = domain::normalize_cod_config(&Value::Object(merged));
                (config, false)
            }
            Err(_) => (
                domain::normalize_bridge_config(&json!({
                    "companion": { "cod": { "mode": mode, "failClosed": fail_closed } }
                })),
                true,
            ),
        }
    }
}

struct RegistryTokenStore {
    app: App,
    shop: String,
}
impl shopify_api::TokenStore for RegistryTokenStore {
    fn save<'a>(
        &'a self,
        _shop: &'a ShopDomain,
        token: &'a TokenData,
    ) -> std::pin::Pin<
        Box<
            dyn std::future::Future<Output = Result<(), Box<dyn std::error::Error + Send + Sync>>>
                + Send
                + 'a,
        >,
    > {
        Box::pin(async move {
            if let Ok(mut inner) = self.app.inner.lock() {
                inner
                    .registry
                    .update(
                        &self.shop,
                        &json!({ "token": token_data_to_value(token), "accessToken": token.access_token }),
                        &now_iso8601(),
                    )
                    .map(|_| ())
                    .map_err(|e| Box::new(e) as Box<dyn std::error::Error + Send + Sync>)
            } else {
                Ok(())
            }
        })
    }
}

fn parse_body(raw: &[u8]) -> Result<Value, String> {
    if raw.is_empty() {
        return Ok(json!({}));
    }
    serde_json::from_slice(raw).map_err(|e| e.to_string())
}

async fn handle(
    State(app): State<App>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
    raw: Bytes,
) -> Response {
    if raw.len() > MAX_BODY {
        return err_resp(500, "request body too large");
    }
    let path = uri.path().to_string();
    let pairs = query_pairs(&uri);
    match route(&app, &method, &path, &uri, &pairs, &headers, &raw).await {
        Ok(r) => r,
        Err((status, msg)) => err_resp(status, &msg),
    }
}
type R = Result<Response, (u16, String)>;
fn bad(status: u16, msg: &str) -> R {
    Ok(err_resp(status, msg))
}

async fn route(
    app: &App,
    method: &Method,
    path: &str,
    uri: &Uri,
    pairs: &[(String, String)],
    headers: &HeaderMap,
    raw: &[u8],
) -> R {
    let env = &app.env;
    if path == "/health" {
        let shops = app.inner.lock().map(|i| i.registry.size()).unwrap_or(0);
        return Ok(json_resp(
            200,
            json!({ "ok": true, "shops": shops }),
            true,
            &[],
        ));
    }
    if (path == "/" || path == "/app") && *method == Method::GET {
        let shop = qget(pairs, "shop").unwrap_or_default();
        if !shop.is_empty() && !is_valid_shop_domain(&shop) {
            return bad(400, "invalid shop");
        }
        if qget(pairs, "hmac").is_some()
            && app
                .auth
                .verify_oauth_query(uri.query().unwrap_or_default())
                .is_err()
        {
            return bad(401, "bad hmac");
        }
        let csp = format!(
            "frame-ancestors https://admin.shopify.com{};",
            if shop.is_empty() {
                String::new()
            } else {
                format!(" https://{shop}")
            }
        );
        return Ok(Response::builder()
            .status(200)
            .header(header::CONTENT_TYPE, "text/html; charset=utf-8")
            .header("content-security-policy", csp)
            .header("x-content-type-options", "nosniff")
            .body(axum::body::Body::from(commerce::render_embedded_home(
                &env.api_key,
                &shop,
            )))
            .unwrap_or_else(|_| StatusCode::INTERNAL_SERVER_ERROR.into_response()));
    }
    if path == "/auth" {
        let shop = qget(pairs, "shop").unwrap_or_default();
        if !is_valid_shop_domain(&shop) {
            return bad(400, "invalid shop");
        }
        let (target, state) = app
            .auth
            .install_url(
                &shop,
                &format!("{}/auth/callback", env.app_url),
                &SCOPES,
                None,
            )
            .map_err(|e| (e.status, e.message))?;
        return Ok(Response::builder()
            .status(302)
            .header(header::LOCATION, target)
            .header(
                header::SET_COOKIE,
                format!("ecomate_oauth_state={state}; HttpOnly; Secure; SameSite=Lax; Path=/"),
            )
            .body(axum::body::Body::empty())
            .unwrap_or_else(|_| StatusCode::INTERNAL_SERVER_ERROR.into_response()));
    }
    if path == "/auth/callback" {
        let signed = match app.auth.verify_oauth_query(uri.query().unwrap_or_default()) {
            Ok(v) => v,
            Err(_) => return bad(401, "bad hmac"),
        };
        let shop = qget(pairs, "shop").unwrap_or_default();
        if !is_valid_shop_domain(&shop) {
            return bad(400, "invalid shop");
        }
        let cookie = header_get(headers, "cookie").unwrap_or_default();
        let cookie_state = cookie
            .split(';')
            .filter_map(|p| p.trim().strip_prefix("ecomate_oauth_state="))
            .next()
            .unwrap_or_default();
        let state = qget(pairs, "state").unwrap_or_default();
        if cookie_state.is_empty() || !ct_eq(cookie_state.as_bytes(), state.as_bytes()) {
            return bad(401, "oauth state mismatch");
        }
        // Expiring offline token (Shopify 2026+ requirement; refresh via TokenStore).
        let token = app
            .auth
            .app()
            .exchange_code_expiring(&signed)
            .await
            .map_err(|e| (500, e.to_string()))?;
        let prev = app.entry(&shop).unwrap_or_else(|| json!({}));
        let mut entry = prev.as_object().cloned().unwrap_or_default();
        entry.insert("shop".into(), json!(shop));
        entry.insert("accessToken".into(), json!(token.access_token));
        entry.insert("token".into(), token_data_to_value(&token));
        entry.insert(
            "scope".into(),
            token
                .scope
                .clone()
                .map(Value::String)
                .unwrap_or_else(|| prev.get("scope").cloned().unwrap_or(Value::Null)),
        );
        entry.entry("ecomate".to_string()).or_insert(Value::Null);
        entry.insert(
            "settings".into(),
            if prev.get("settings").is_some_and(|v| !v.is_null()) {
                normalize_settings(prev.get("settings").unwrap_or(&Value::Null), &env.raw)
            } else {
                default_settings(&env.raw)
            },
        );
        if let Ok(mut inner) = app.inner.lock() {
            inner
                .registry
                .set(&shop, &Value::Object(entry), &now_iso8601())
                .map_err(|e| (500, e.0))?;
        }
        return Ok(Response::builder()
            .status(302)
            .header(
                header::LOCATION,
                format!("https://{shop}/admin/apps/{}", env.api_key),
            )
            .header(
                header::SET_COOKIE,
                "ecomate_oauth_state=; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=0",
            )
            .body(axum::body::Body::empty())
            .unwrap_or_else(|_| StatusCode::INTERNAL_SERVER_ERROR.into_response()));
    }
    if path == "/webhooks" && *method == Method::POST {
        let hv = headers_vec(headers);
        let webhook = match verify_webhook(&hv, raw, &env.api_secret) {
            Ok(w) => w,
            Err(_) => return bad(401, "bad hmac"),
        };
        let topic = webhook.topic().to_string();
        let shop = webhook.shop().to_string();
        let payload = parse_body(raw).map_err(|e| (500, e))?;
        let entry = app.entry(&shop);
        if topic == "app/uninstalled" || topic == "shop/redact" {
            if let Ok(mut inner) = app.inner.lock() {
                let _ = inner.registry.delete(&shop);
                inner.config_cache.remove(&shop);
            }
        }
        if let Some(entry) = &entry
            && let Some(bridge) = app.bridge(entry)
        {
            if topic == "orders/create" {
                let attr = domain::attribution_from_note_attributes(payload.get("note_attributes"));
                let body = json!({
                    "action": "complete",
                    "phone": payload.get("phone").cloned()
                        .or_else(|| payload.pointer("/customer/phone").cloned())
                        .or_else(|| payload.pointer("/shipping_address/phone").cloned()),
                    "fingerprint": attr.get("ctx_id").cloned().unwrap_or(Value::Null),
                    "externalOrderId": s(payload.get("id")),
                });
                let _ = app.run_spec(&bridge.incomplete_order(&body, &ts())).await;
            }
            if (topic == "checkouts/create" || topic == "checkouts/update")
                && let Some(phone) = payload
                    .get("phone")
                    .or_else(|| payload.pointer("/shipping_address/phone"))
                    .or_else(|| payload.pointer("/billing_address/phone"))
                    .filter(|v| truthy(Some(v)))
            {
                let items: Vec<Value> = payload
                    .get("line_items")
                    .and_then(Value::as_array)
                    .map(|a| {
                        a.iter()
                            .map(|li| json!({
                                "id": s(li.get("variant_id").filter(|v| !v.is_null()).or_else(|| li.get("product_id"))),
                                "sku": li.get("sku").cloned().unwrap_or(Value::Null),
                                "name": li.get("title").cloned().unwrap_or(Value::Null),
                                "price": li.get("price").and_then(|p| p.as_f64().or_else(|| p.as_str().and_then(|x| x.parse().ok()))),
                                "quantity": li.get("quantity").cloned().unwrap_or(Value::Null),
                            }))
                            .collect()
                    })
                    .unwrap_or_default();
                let name = [
                    s(payload.pointer("/shipping_address/first_name")),
                    s(payload.pointer("/shipping_address/last_name")),
                ]
                .into_iter()
                .filter(|x| !x.is_empty())
                .collect::<Vec<_>>()
                .join(" ");
                let body = json!({
                    "action": "capture", "phone": phone, "name": name,
                    "email": payload.get("email").cloned().unwrap_or(Value::Null),
                    "items": items,
                    "fingerprint": format!("checkout:{}", s(payload.get("token").filter(|v| !v.is_null()).or_else(|| payload.get("id")))),
                    "url": payload.get("abandoned_checkout_url").cloned().unwrap_or(Value::Null),
                });
                let _ = app.run_spec(&bridge.incomplete_order(&body, &ts())).await;
            }
        }
        return Ok(json_resp(200, json!({ "ok": true }), true, &[]));
    }
    if let Some(rest) = path.strip_prefix("/api/admin/") {
        let _ = rest;
        return admin_route(app, method, path, pairs, headers, raw).await;
    }
    if path == "/api/pixel-event" && *method == Method::POST {
        let body = parse_body(raw).map_err(|e| (500, e))?;
        if domain::NEVER_SEND.contains(&s(body.get("shopifyEventName")).as_str())
            || domain::NEVER_SEND.contains(&s(body.get("eventName")).as_str())
        {
            return Ok(json_resp(
                200,
                json!({ "accepted": false, "status": "purchase_never_sent_by_app" }),
                true,
                &[],
            ));
        }
        let Some(entry) = app
            .entry(&s(body.get("shop")))
            .filter(|e| e.get("ecomate").is_some_and(|v| !v.is_null()))
        else {
            return bad(404, "shop not linked");
        };
        if !tracking_effective(&app.settings_of(&entry)) {
            return Ok(json_resp(
                200,
                json!({ "accepted": false, "status": "tracking_not_enabled" }),
                true,
                &[],
            ));
        }
        let config = app.get_config(&entry, false).await.map_err(|e| (500, e))?;
        let mut consent = body.get("consent").cloned().unwrap_or_else(|| json!({}));
        consent["required"] = config
            .get("consentRequired")
            .cloned()
            .unwrap_or(Value::Null);
        if !domain::consent_allows(&consent) {
            return Ok(json_resp(
                200,
                json!({ "accepted": false, "status": "consent_declined" }),
                true,
                &[],
            ));
        }
        let ev = domain::build_event(&body).map_err(|e| (500, e))?;
        let sku = ev
            .get("skuMissingCount")
            .and_then(Value::as_i64)
            .unwrap_or(0);
        let mode = domain::server_mode(Some(&config), env.server_events_mode.as_deref());
        let mut out = Map::new();
        if sku != 0 {
            out.insert("skuMissingCount".into(), json!(sku));
            out.insert("warning".into(), json!("sku_missing_fallback_content_id"));
        }
        match mode {
            "off" => {
                out.insert("accepted".into(), json!(false));
                out.insert("status".into(), json!("server_events_off"));
                out.insert(
                    "eventId".into(),
                    ev.get("eventId").cloned().unwrap_or(Value::Null),
                );
                return Ok(json_resp(200, Value::Object(out), true, &[]));
            }
            "direct-unconfigured" => {
                out.insert("accepted".into(), json!(false));
                out.insert("status".into(), json!("direct_tokens_not_in_config_yet"));
                out.insert(
                    "eventId".into(),
                    ev.get("eventId").cloned().unwrap_or(Value::Null),
                );
                return Ok(json_resp(200, Value::Object(out), true, &[]));
            }
            "bridge" => {
                let bridge = app.bridge(&entry).ok_or((500, "shop not linked".into()))?;
                let payload = json!({
                    "eventName": ev.get("bridgeEventName"), "eventId": ev.get("eventId"),
                    "eventTime": ev.get("eventTime"), "ctxId": ev.get("ctxId"),
                    "consent": { "optedOut": false },
                    "customData": {
                        "currency": ev.get("currency"), "value": ev.get("value"),
                        "content_ids": ev.get("contentIds"), "contents": ev.get("contents"),
                        "num_items": ev.get("numItems"), "search_string": ev.get("searchString"),
                    },
                    "userData": ev.get("userData"),
                });
                let spec = bridge
                    .tracking_event(&payload, &ts())
                    .map_err(|e| (500, e))?;
                let mut res = app.run_spec(&spec).await.map_err(|e| (500, e))?;
                res["mode"] = json!(mode);
                if sku != 0 {
                    res["skuMissingCount"] = json!(sku);
                    res["warning"] = json!("sku_missing_fallback_content_id");
                }
                return Ok(json_resp(200, res, true, &[]));
            }
            _ => {
                let statuses = send_direct(app, &config, &ev, headers).await;
                out.insert("accepted".into(), json!(true));
                out.insert("status".into(), json!("direct_sent"));
                out.insert(
                    "eventId".into(),
                    ev.get("eventId").cloned().unwrap_or(Value::Null),
                );
                out.insert("statuses".into(), json!(statuses));
                return Ok(json_resp(200, Value::Object(out), true, &[]));
            }
        }
    }
    if path == "/api/checkout-check" && *method == Method::POST {
        let body = parse_body(raw).map_err(|e| (500, e))?;
        let Some(entry) = app
            .entry(&s(body.get("shop")))
            .filter(|e| e.get("ecomate").is_some_and(|v| !v.is_null()))
        else {
            return Ok(json_resp(
                200,
                json!({ "allowed": true, "reason": "not_linked_fail_open" }),
                true,
                &[],
            ));
        };
        let settings = app.settings_of(&entry);
        let config = app.get_config(&entry, false).await.ok();
        let phone_raw = s(body.get("phone"));
        let phone = normalize_bd_phone(&phone_raw).unwrap_or_else(|| phone_raw.clone());
        let phone_valid = if truthy(settings.pointer("/guards/phoneValidation")) {
            domain::valid_phone_for_checkout(
                body.get("phone"),
                config
                    .as_ref()
                    .and_then(|c| c.pointer("/guards/phoneValidation")),
            )
        } else {
            true
        };
        let ip = domain::client_ip_from(&json!({
            "bodyIp": body.get("ip"), "forwardedFor": header_get(headers, "x-forwarded-for"),
        }));
        let (mut contact, mut restriction, mut bridge_error) = (None, None, false);
        let need = truthy(settings.pointer("/guards/blocklist"))
            || truthy(settings.pointer("/guards/orderRestriction"));
        if need {
            match app.bridge(&entry) {
                Some(bridge) => {
                    let c = if truthy(settings.pointer("/guards/blocklist")) {
                        app.run_spec(&bridge.contact_check(&phone, &ip, &ts()))
                            .await
                    } else {
                        Ok(Value::Null)
                    };
                    let r = if truthy(settings.pointer("/guards/orderRestriction")) {
                        app.run_spec(&bridge.restriction_check(&phone, &ip, &ts()))
                            .await
                    } else {
                        Ok(Value::Null)
                    };
                    match (c, r) {
                        (Ok(c), Ok(r)) => {
                            contact = if c.is_null() { None } else { Some(c) };
                            restriction = if r.is_null() { None } else { Some(r) };
                        }
                        _ => bridge_error = true,
                    }
                    if let Some(r) = restriction.clone()
                        && truthy(r.get("deferToSite"))
                        && truthy(r.get("enabled"))
                        && entry.get("accessToken").is_some_and(|v| !v.is_null())
                    {
                        let mins = r
                            .get("timeWindowMinutes")
                            .and_then(Value::as_i64)
                            .unwrap_or(0);
                        let since = iso8601_utc(now_unix_sec() - mins * 60);
                        if let Ok(data) = app
                            .graphql(&entry, RECENT_ORDERS_QUERY, recent_orders_variables(&since))
                            .await
                        {
                            let orders =
                                data.pointer("/orders/nodes").cloned().unwrap_or(json!([]));
                            let local = domain::site_only_restriction(&json!({
                                "orders": orders, "phone": phone,
                                "maxOrders": r.get("maxOrders"), "timeWindowMinutes": r.get("timeWindowMinutes"),
                            }));
                            if local.get("allowed") == Some(&json!(false)) {
                                let mut updated = r;
                                updated["allowed"] = json!(false);
                                updated["reason"] = json!("order_restriction");
                                restriction = Some(updated);
                            }
                        }
                    }
                }
                None => bridge_error = true,
            }
        }
        let mut decision = domain::checkout_decision(&json!({
            "contact": contact, "restriction": restriction, "phoneValid": phone_valid,
            "bridgeError": bridge_error,
            "failClosed": settings.get("failMode").and_then(Value::as_str) == Some("closed"),
            "messages": {
                "orderBlockPhone": config.as_ref().and_then(|c| c.pointer("/blockingMessages/orderBlockPhone")),
                "ip_blocked": config.as_ref().and_then(|c| c.pointer("/blockingMessages/orderBlockIp")),
            },
        }));
        decision["codMode"] = settings.get("codMode").cloned().unwrap_or(Value::Null);
        return Ok(json_resp(200, decision, true, &[]));
    }
    if path == "/api/incomplete" && *method == Method::POST {
        let body = parse_body(raw).map_err(|e| (500, e))?;
        let Some(entry) = app
            .entry(&s(body.get("shop")))
            .filter(|e| e.get("ecomate").is_some_and(|v| !v.is_null()))
        else {
            return bad(404, "shop not linked");
        };
        if !truthy(app.settings_of(&entry).pointer("/guards/incompleteCapture")) {
            return Ok(json_resp(
                200,
                json!({ "accepted": false, "status": "disabled" }),
                true,
                &[],
            ));
        }
        let config = app.get_config(&entry, false).await.map_err(|e| (500, e))?;
        if !truthy(config.pointer("/guards/incompleteCapture/enabled")) {
            return Ok(json_resp(
                200,
                json!({ "accepted": false, "status": "disabled" }),
                true,
                &[],
            ));
        }
        let bridge = app.bridge(&entry).ok_or((500, "shop not linked".into()))?;
        let payload = json!({
            "action": if body.get("action").and_then(Value::as_str) == Some("complete") { "complete" } else { "capture" },
            "phone": body.get("phone"), "name": body.get("name"), "email": body.get("email"),
            "address": body.get("address"), "items": body.get("items").cloned().unwrap_or(json!([])),
            "fingerprint": body.get("fingerprint"), "ctxId": body.get("ctxId"),
            "url": body.get("url"), "paymentMethod": body.get("paymentMethod"),
        });
        let out = app
            .run_spec(&bridge.incomplete_order(&payload, &ts()))
            .await
            .map_err(|e| (500, e))?;
        return Ok(json_resp(200, out, true, &[]));
    }
    if path == "/api/cod/districts" && *method == Method::GET {
        return Ok(json_resp(
            200,
            json!({ "districts": domain::districts_payload() }),
            true,
            &[("cache-control", "public, max-age=86400".into())],
        ));
    }
    if path == "/api/cod/config" && *method == Method::GET {
        let Some(entry) = app
            .entry(&qget(pairs, "shop").unwrap_or_default())
            .filter(|e| e.get("ecomate").is_some_and(|v| !v.is_null()))
        else {
            return bad(404, "shop not linked");
        };
        let (config, config_error) = app.cod_config_for(&entry).await;
        if config_error && truthy(config.pointer("/cod/failClosed")) {
            return bad(503, "config_unavailable_fail_closed");
        }
        return Ok(json_resp(
            200,
            json!({
                "currency": config.get("currency"), "cod": config.get("cod"),
                "codCeiling": config.pointer("/guards/codCeiling"), "configError": config_error,
            }),
            true,
            &[],
        ));
    }
    if path == "/api/cod/lead" && *method == Method::POST {
        let body = parse_body(raw).map_err(|e| (500, e))?;
        let Some(entry) = app
            .entry(&s(body.get("shop")))
            .filter(|e| e.get("ecomate").is_some_and(|v| !v.is_null()))
        else {
            return bad(404, "shop not linked");
        };
        let ip = domain::client_ip_from(
            &json!({ "forwardedFor": header_get(headers, "x-forwarded-for") }),
        );
        let limit = {
            let mut inner = app.inner.lock().map_err(|_| (500, "lock".into()))?;
            inner
                .cod_lead
                .check(&format!("{}:{ip}", s(body.get("shop"))))
        };
        if limit.get("allowed") != Some(&json!(true)) {
            let retry = (limit
                .get("retryAfterMs")
                .and_then(Value::as_f64)
                .unwrap_or(0.0)
                / 1000.0)
                .ceil();
            return Ok(json_resp(
                429,
                json!({ "error": "rate_limited" }),
                true,
                &[("retry-after", format!("{retry:.0}"))],
            ));
        }
        let (config, _) = app.cod_config_for(&entry).await;
        let spec = commerce::capture_cod_lead_spec(&config, &body);
        if spec.get("kind").and_then(Value::as_str) == Some("respond") {
            let status = spec.get("status").and_then(Value::as_u64).unwrap_or(200) as u16;
            return Ok(json_resp(
                status,
                spec.get("body").cloned().unwrap_or(json!({})),
                true,
                &[],
            ));
        }
        let bridge = app.bridge(&entry).ok_or((500, "shop not linked".into()))?;
        let payload = spec.get("bridgePayload").cloned().unwrap_or(json!({}));
        let mut out = app
            .run_spec(&bridge.incomplete_order(&payload, &ts()))
            .await
            .map_err(|e| (500, e))?;
        out["accepted"] = json!(true);
        return Ok(json_resp(200, out, true, &[]));
    }
    if path == "/api/cod/order" && *method == Method::POST {
        return cod_order(app, headers, raw).await;
    }
    if path == "/api/config" && *method == Method::GET {
        let Some(entry) = app
            .entry(&qget(pairs, "shop").unwrap_or_default())
            .filter(|e| e.get("ecomate").is_some_and(|v| !v.is_null()))
        else {
            return bad(404, "shop not linked");
        };
        let config = app.get_config(&entry, false).await.map_err(|e| (500, e))?;
        return Ok(json_resp(
            200,
            domain::public_config(&config, Some(&app.settings_of(&entry))),
            true,
            &[],
        ));
    }
    if path == "/api/thankyou-config" && *method == Method::GET {
        let Some(entry) = app.entry(&qget(pairs, "shop").unwrap_or_default()) else {
            return bad(404, "shop not installed");
        };
        let settings = app.settings_of(&entry);
        let config = if entry.get("ecomate").is_some_and(|v| !v.is_null()) {
            app.get_config(&entry, false).await.ok()
        } else {
            None
        };
        return Ok(json_resp(
            200,
            json!({
                "currency": config.as_ref().and_then(|c| c.get("currency")).cloned().unwrap_or(json!("BDT")),
                "thankYou": domain::merge_thank_you_config(settings.get("thankYou"), config.as_ref().and_then(|c| c.get("thankYou"))),
                "settings": public_settings(&settings),
            }),
            true,
            &[],
        ));
    }
    if path == "/proxy/track" && *method == Method::POST {
        if app
            .auth
            .verify_app_proxy(uri.query().unwrap_or_default())
            .is_err()
        {
            return Ok(json_resp(
                401,
                json!({ "error": "bad signature" }),
                false,
                &[],
            ));
        }
        let shop = qget(pairs, "shop").unwrap_or_default();
        if !is_valid_shop_domain(&shop) {
            return Ok(json_resp(
                400,
                json!({ "error": "invalid shop" }),
                false,
                &[],
            ));
        }
        let Some(entry) = app
            .entry(&shop)
            .filter(|e| e.get("accessToken").is_some_and(|v| !v.is_null()))
        else {
            return Ok(json_resp(
                404,
                json!({ "found": false, "error": "app_not_connected" }),
                false,
                &[],
            ));
        };
        let body = parse_body(raw).map_err(|e| (500, e))?;
        let ip = domain::client_ip_from(
            &json!({ "forwardedFor": header_get(headers, "x-forwarded-for") }),
        );
        let phone_key =
            normalize_bd_phone(&s(body.get("phone"))).unwrap_or_else(|| "invalid".into());
        for (which, key) in [
            (0, format!("{shop}:ip:{ip}")),
            (1, format!("{shop}:phone:{phone_key}")),
        ] {
            let limit = {
                let mut inner = app.inner.lock().map_err(|_| (500, "lock".into()))?;
                if which == 0 {
                    inner.track_ip.check(&key)
                } else {
                    inner.track_phone.check(&key)
                }
            };
            if limit.get("allowed") != Some(&json!(true)) {
                let retry = (limit
                    .get("retryAfterMs")
                    .and_then(Value::as_f64)
                    .unwrap_or(0.0)
                    / 1000.0)
                    .ceil();
                return Ok(json_resp(
                    429,
                    json!({ "found": false, "error": "rate_limited" }),
                    false,
                    &[
                        ("retry-after", format!("{retry:.0}")),
                        ("cache-control", "no-store".into()),
                    ],
                ));
            }
        }
        let plan = commerce::tracking_lookup_plan(
            body.get("orderNumber").unwrap_or(&Value::Null),
            body.get("phone").unwrap_or(&Value::Null),
        );
        if plan.get("kind").and_then(Value::as_str) != Some("search") {
            let status = plan.get("status").and_then(Value::as_u64).unwrap_or(404) as u16;
            return Ok(json_resp(
                status,
                plan.get("body").cloned().unwrap_or(json!({})),
                false,
                &[("cache-control", "no-store".into())],
            ));
        }
        let normalized = s(plan.get("normalizedPhone"));
        let mut seen = HashSet::new();
        if let Some(queries) = plan.get("queries").and_then(Value::as_array) {
            for q in queries {
                let (query, vars) = commerce::search_orders_query(&s(Some(q)));
                let data = app
                    .graphql(&entry, &query, vars)
                    .await
                    .map_err(|e| (500, e))?;
                let orders = commerce::parse_search_orders(&data);
                if let Some(hit) = commerce::tracking_lookup_batch(&orders, &normalized, &mut seen)
                {
                    let status = hit.get("status").and_then(Value::as_u64).unwrap_or(200) as u16;
                    return Ok(json_resp(
                        status,
                        hit.get("body").cloned().unwrap_or(json!({})),
                        false,
                        &[("cache-control", "no-store".into())],
                    ));
                }
            }
        }
        let nf = commerce::tracking_not_found();
        return Ok(json_resp(
            404,
            nf.get("body").cloned().unwrap_or(json!({})),
            false,
            &[("cache-control", "no-store".into())],
        ));
    }
    bad(404, "not found")
}

async fn admin_route(
    app: &App,
    method: &Method,
    path: &str,
    pairs: &[(String, String)],
    headers: &HeaderMap,
    raw: &[u8],
) -> R {
    let body = if *method == Method::POST {
        parse_body(raw).map_err(|e| (500, e))?
    } else {
        json!({})
    };
    let claimed = body
        .get("shop")
        .and_then(Value::as_str)
        .map(str::to_string)
        .or_else(|| qget(pairs, "shop"));
    let identity = match authorize_admin(
        &app.auth,
        &headers_vec(headers),
        method.as_str(),
        path,
        raw,
        claimed.as_deref(),
        now_unix_sec(),
    ) {
        Ok(i) => i,
        Err(e) => {
            return Ok(json_resp(
                e.status,
                json!({ "error": e.message, "code": e.code }),
                false,
                &[],
            ));
        }
    };
    let shop = identity.shop.clone();
    let mut entry = app.entry(&shop);
    if entry.is_none() && identity.via == "session_token" {
        let shell = json!({ "shop": shop, "accessToken": null, "ecomate": null, "settings": default_settings(&app.env.raw) });
        if let Ok(mut inner) = app.inner.lock() {
            entry = inner.registry.set(&shop, &shell, &now_iso8601()).ok();
        }
    }
    let Some(entry) = entry else {
        return Ok(json_resp(
            404,
            json!({ "error": "shop not installed" }),
            false,
            &[],
        ));
    };
    let settings = app.settings_of(&entry);
    if path == "/api/admin/status" && *method == Method::GET {
        let linked = entry.get("ecomate").is_some_and(|v| !v.is_null());
        let mut settings_out = settings.clone();
        settings_out["trackingEnabled"] = json!(tracking_effective(&settings));
        let mut out = json!({
            "shop": shop, "installed": true, "linked": linked,
            "storeId": entry.pointer("/ecomate/storeId").cloned().unwrap_or(Value::Null),
            "lastSyncAt": entry.get("lastSyncAt").cloned().unwrap_or(Value::Null),
            "settings": settings_out,
            "next": if linked { Value::Null } else { json!("Link EcoMate store (store ID + bridge secret)") },
        });
        if !linked {
            out["warnings"] = domain::duplicate_warnings(&json!({}));
            return Ok(json_resp(200, out, false, &[]));
        }
        let config = app
            .get_config(&entry, qget(pairs, "refresh").as_deref() == Some("1"))
            .await
            .map_err(|e| (500, e))?;
        let mut warnings = domain::duplicate_warnings(&json!({}));
        if entry.get("accessToken").is_some_and(|v| !v.is_null())
            && let Ok(data) = app
                .graphql(&entry, "query { webPixels(first: 20) { nodes { id app { id title } } } scriptTags(first: 50) { nodes { src } } }", json!({}))
                .await
        {
            warnings = domain::duplicate_warnings(&json!({
                "webPixels": data.pointer("/webPixels/nodes").cloned().unwrap_or(json!([])),
                "scriptTags": data.pointer("/scriptTags/nodes").cloned().unwrap_or(json!([])),
            }));
        }
        out["config"] = domain::public_config(&config, Some(&settings));
        out["platforms"] = config.get("platforms").cloned().unwrap_or(Value::Null);
        out["serverMode"] = json!(if tracking_effective(&settings) {
            domain::server_mode(Some(&config), app.env.server_events_mode.as_deref())
        } else {
            "tracking_not_enabled"
        });
        out["phoneBlocklist"] = domain::phone_blocklist_status(Some(&config), None);
        out["warnings"] = warnings;
        return Ok(json_resp(200, out, false, &[]));
    }
    if path == "/api/admin/link" && *method == Method::POST {
        let base_url = s(body.get("baseUrl")).trim_end_matches('/').to_string();
        let store_id = s(body.get("storeId")).trim().to_string();
        let secret = s(body.get("secret"));
        let local =
            base_url.starts_with("http://localhost") || base_url.starts_with("http://127.0.0.1");
        if !(base_url.starts_with("https://") || local) || store_id.is_empty() || secret.len() < 8 {
            return Ok(json_resp(
                400,
                json!({ "error": "baseUrl (https), storeId and bridge secret (min 8 chars) required" }),
                false,
                &[],
            ));
        }
        let bridge = BridgeClient::new(&base_url, &store_id, &secret).map_err(|e| (400, e))?;
        if let Err(e) = app.run_spec(&bridge.config(&ts())).await {
            return Ok(json_resp(
                422,
                json!({ "error": format!("EcoMate link verification failed: {e}") }),
                false,
                &[],
            ));
        }
        if let Ok(mut inner) = app.inner.lock() {
            let _ = inner.registry.update(&shop, &json!({ "ecomate": { "baseUrl": base_url, "storeId": store_id, "secret": secret } }), &now_iso8601());
            inner.config_cache.remove(&shop);
        }
        return Ok(json_resp(
            200,
            json!({ "linked": true, "storeId": store_id, "next": "Sync config to activate pixel, guards and thank-you block" }),
            false,
            &[],
        ));
    }
    if path == "/api/admin/settings" && *method == Method::POST {
        let mut patch = body.clone();
        if let Some(o) = patch.as_object_mut() {
            o.remove("shop");
        }
        let next = match apply_settings_patch(
            &settings,
            &patch,
            &now_iso8601(),
            identity.sub.as_ref().and_then(Value::as_str),
            &app.env.raw,
        ) {
            Ok(v) => v,
            Err(e) => {
                return Ok(json_resp(
                    e.status,
                    json!({ "error": e.message, "code": e.code }),
                    false,
                    &[],
                ));
            }
        };
        if let Ok(mut inner) = app.inner.lock() {
            let _ = inner
                .registry
                .update(&shop, &json!({ "settings": next }), &now_iso8601());
        }
        let mut sync_warning = None;
        if let Some(fresh) = app.entry(&shop)
            && fresh.get("ecomate").is_some_and(|v| !v.is_null())
            && fresh.get("accessToken").is_some_and(|v| !v.is_null())
            && let Err(e) = app.sync_shop(&fresh).await
        {
            sync_warning = Some(e);
        }
        let mut out_settings = next.clone();
        out_settings["trackingEnabled"] = json!(tracking_effective(&next));
        let mut out = json!({ "settings": out_settings });
        if let Some(w) = sync_warning {
            out["syncWarning"] = json!(w);
            out["next"] = json!("Settings saved; run Sync config to push them to Shopify");
        }
        return Ok(json_resp(200, out, false, &[]));
    }
    if path == "/api/admin/sync" && *method == Method::POST {
        if !entry.get("ecomate").is_some_and(|v| !v.is_null()) {
            return Ok(json_resp(
                409,
                json!({ "error": "shop not linked to EcoMate yet" }),
                false,
                &[],
            ));
        }
        if !entry.get("accessToken").is_some_and(|v| !v.is_null()) {
            return Ok(json_resp(
                409,
                json!({ "error": "no Shopify access token for this shop; reinstall the app" }),
                false,
                &[],
            ));
        }
        let synced = app.sync_shop(&entry).await.map_err(|e| (500, e))?;
        return Ok(json_resp(
            200,
            json!({
                "synced": true,
                "webPixelId": synced.pointer("/pixel/webPixelId").cloned().unwrap_or(Value::Null),
                "phoneBlocklist": synced.get("phoneBlocklist").cloned().unwrap_or(Value::Null),
            }),
            false,
            &[],
        ));
    }
    Ok(json_resp(404, json!({ "error": "not found" }), false, &[]))
}

async fn cod_order(app: &App, headers: &HeaderMap, raw: &[u8]) -> R {
    let mut body = parse_body(raw).map_err(|e| (500, e))?;
    if body.get("idempotencyKey").is_none_or(|v| v.is_null())
        && let Some(k) = header_get(headers, "idempotency-key")
    {
        body["idempotencyKey"] = json!(k);
    }
    let shop = s(body.get("shop"));
    let Some(entry) = app
        .entry(&shop)
        .filter(|e| e.get("ecomate").is_some_and(|v| !v.is_null()))
    else {
        return bad(404, "shop not linked");
    };
    let ip =
        domain::client_ip_from(&json!({ "forwardedFor": header_get(headers, "x-forwarded-for") }));
    let phone = normalize_bd_phone(&s(body.get("phone")));
    let mut keys = vec![(0, format!("{shop}:ip:{ip}"))];
    if let Some(p) = &phone {
        keys.push((1, format!("{shop}:phone:{p}")));
    }
    for (which, key) in keys {
        let limit = {
            let mut inner = app.inner.lock().map_err(|_| (500, "lock".into()))?;
            if which == 0 {
                inner.cod_ip.check(&key)
            } else {
                inner.cod_phone.check(&key)
            }
        };
        if limit.get("allowed") != Some(&json!(true)) {
            let retry = (limit
                .get("retryAfterMs")
                .and_then(Value::as_f64)
                .unwrap_or(0.0)
                / 1000.0)
                .ceil();
            return Ok(json_resp(
                429,
                json!({ "ok": false, "error": "rate_limited" }),
                true,
                &[("retry-after", format!("{retry:.0}"))],
            ));
        }
    }
    let (config, config_error) = app.cod_config_for(&entry).await;
    if config_error && truthy(config.pointer("/cod/failClosed")) {
        return Ok(json_resp(
            503,
            json!({ "ok": false, "error": "config_unavailable_fail_closed" }),
            true,
            &[],
        ));
    }
    let fail_closed = truthy(config.pointer("/cod/failClosed"));
    let pre = commerce::place_cod_order_precheck(&shop, &config, &body, fail_closed);
    if pre.get("kind").and_then(Value::as_str) == Some("respond") {
        let status = pre.get("status").and_then(Value::as_u64).unwrap_or(422) as u16;
        return Ok(json_resp(
            status,
            pre.get("body").cloned().unwrap_or(json!({})),
            true,
            &[],
        ));
    }
    let value = pre.get("value").cloned().unwrap_or(json!({}));
    let idem_key = s(pre.get("idempotencyKey"));
    let fingerprint = s(pre.get("fingerprint"));
    let begin = {
        let mut inner = app.inner.lock().map_err(|_| (500, "lock".into()))?;
        inner.idempotency.begin(&idem_key, &fingerprint)
    };
    match begin {
        commerce::IdempotencyBegin::Replay(result) => {
            let status = result.get("status").and_then(Value::as_u64).unwrap_or(200) as u16;
            return Ok(json_resp(
                status,
                result.get("body").cloned().unwrap_or(json!({})),
                true,
                &[],
            ));
        }
        commerce::IdempotencyBegin::Conflict => {
            let out = commerce::place_cod_error_body(&json!({
                "code": "idempotency_conflict", "message": "idempotency key reused with different payload",
            }));
            let status = out.get("status").and_then(Value::as_u64).unwrap_or(409) as u16;
            return Ok(json_resp(
                status,
                out.get("body").cloned().unwrap_or(json!({})),
                true,
                &[],
            ));
        }
        commerce::IdempotencyBegin::InFlight => {
            return Ok(json_resp(
                409,
                json!({ "ok": false, "error": "idempotency_in_flight" }),
                true,
                &[],
            ));
        }
        commerce::IdempotencyBegin::Fresh => {}
    }
    let result = cod_order_inner(app, &entry, &config, &value, &ip, fail_closed).await;
    let (status, out_body) = match &result {
        Ok(v) => (
            v.get("status").and_then(Value::as_u64).unwrap_or(201) as u16,
            v.get("body").cloned().unwrap_or(json!({})),
        ),
        Err(e) => {
            let out = commerce::place_cod_error_body(e);
            (
                out.get("status").and_then(Value::as_u64).unwrap_or(502) as u16,
                out.get("body").cloned().unwrap_or(json!({})),
            )
        }
    };
    if let Ok(mut inner) = app.inner.lock() {
        if result.is_ok() {
            inner.idempotency.complete(
                &idem_key,
                json!({ "status": status, "body": out_body.clone() }),
            );
        } else {
            inner.idempotency.fail(&idem_key);
        }
    }
    Ok(json_resp(status, out_body, true, &[]))
}

async fn cod_order_inner(
    app: &App,
    entry: &Value,
    config: &Value,
    value: &Value,
    ip: &str,
    fail_closed: bool,
) -> Result<Value, Value> {
    let shop = s(entry.get("shop"));
    let items = value.get("items").cloned().unwrap_or(json!([]));
    let (query, vars) = commerce::price_items_query(&items);
    let data = app
        .graphql(entry, &query, vars)
        .await
        .map_err(|e| json!({ "code": "shopify_error", "message": e }))?;
    let priced = commerce::parse_price_items(&data, &items)?;
    // Lead capture best-effort.
    if let Some(bridge) = app.bridge(entry) {
        if let Some(payload) = commerce::place_cod_lead_capture_payload(
            config,
            value,
            priced.get("lines").unwrap_or(&Value::Null),
        ) {
            let _ = app
                .run_spec(&bridge.incomplete_order(&payload, &ts()))
                .await;
        }
    }
    // Live guard.
    let phone = s(value.get("phone"));
    let subtotal = priced
        .get("subtotal")
        .and_then(Value::as_f64)
        .unwrap_or(0.0);
    let (mut contact, mut restriction, mut bridge_error) = (None, None, false);
    if let Some(bridge) = app.bridge(entry) {
        match (
            app.run_spec(&bridge.contact_check(&phone, ip, &ts())).await,
            app.run_spec(&bridge.restriction_check(&phone, ip, &ts()))
                .await,
        ) {
            (Ok(c), Ok(r)) => {
                contact = Some(c);
                restriction = Some(r);
            }
            _ => bridge_error = true,
        }
    } else {
        bridge_error = true;
    }
    let mut recent = None;
    if let Some(r) = &restriction
        && truthy(r.get("deferToSite"))
        && truthy(r.get("enabled"))
    {
        let mins = r
            .get("timeWindowMinutes")
            .and_then(Value::as_i64)
            .unwrap_or(0);
        let since = iso8601_utc(now_unix_sec() - mins * 60);
        if let Ok(data) = app
            .graphql(entry, RECENT_ORDERS_QUERY, recent_orders_variables(&since))
            .await
        {
            recent = data.pointer("/orders/nodes").cloned();
        }
    }
    let decision = commerce::evaluate_cod_guard(
        config,
        &phone,
        subtotal,
        contact.as_ref(),
        restriction.as_ref(),
        bridge_error,
        fail_closed,
        recent.as_ref(),
        now_ms(),
    );
    if decision.get("allowed") != Some(&json!(true)) {
        return Err(
            json!({ "code": "guard_blocked", "message": decision.get("message"), "decision": decision }),
        );
    }
    // Draft create/complete, tag lookup first (dedupe).
    let currency = s(config.get("currency"));
    let idem = s(value.get("idempotencyKey"));
    let (q, vars) = commerce::draft_by_tag_query(&shop, &idem);
    let existing = app
        .graphql(entry, &q, vars)
        .await
        .map_err(|e| json!({ "code": "shopify_error", "message": e }))?;
    let tag_decision = commerce::draft_by_tag_decision(&existing);
    let order = if tag_decision.get("kind").and_then(Value::as_str) == Some("replay") {
        tag_decision.get("order").cloned().unwrap_or(json!({}))
    } else {
        let draft_id = match tag_decision.get("draftId").and_then(Value::as_str) {
            Some(id) => id.to_string(),
            None => {
                let (q, vars) = commerce::draft_create_query(
                    &shop,
                    value,
                    if currency.is_empty() {
                        None
                    } else {
                        Some(currency.as_str())
                    },
                );
                let data = app
                    .graphql(entry, &q, vars)
                    .await
                    .map_err(|e| json!({ "code": "shopify_error", "message": e }))?;
                commerce::parse_draft_create(&data)?
            }
        };
        let (q, vars) = commerce::draft_complete_query(&draft_id);
        let data = app
            .graphql(entry, &q, vars)
            .await
            .map_err(|e| json!({ "code": "shopify_error", "message": e }))?;
        commerce::parse_draft_complete(&data, &draft_id)?
    };
    if let Some(bridge) = app.bridge(entry) {
        let payload = commerce::place_cod_lead_complete_payload(value, &order);
        let _ = app
            .run_spec(&bridge.incomplete_order(&payload, &ts()))
            .await;
    }
    Ok(commerce::place_cod_success_body(
        &order,
        &priced,
        config,
        decision.get("reason").and_then(Value::as_str),
        false,
    ))
}

async fn send_direct(app: &App, config: &Value, ev: &Value, headers: &HeaderMap) -> Vec<Value> {
    let tokens = config.get("serverTokens").cloned().unwrap_or(json!({}));
    let user = ev.get("userData").cloned().unwrap_or(json!({}));
    let email_hash = user
        .get("email")
        .and_then(Value::as_str)
        .map(|e| domain::sha256_hex(&e.trim().to_lowercase()));
    let phone_hash = user
        .get("phone")
        .and_then(Value::as_str)
        .map(|p| domain::sha256_hex(&normalize_bd_phone(p).unwrap_or_else(|| p.to_string())));
    let opts = json!({
        "fbp": user.get("fbp"), "fbc": user.get("fbc"),
        "clientIp": header_get(headers, "x-forwarded-for").map(|v| v.split(',').next().unwrap_or_default().trim()),
        "userAgent": header_get(headers, "user-agent"),
        "emailHash": email_hash, "phoneHash": phone_hash,
        "pixelCode": config.pointer("/platforms/tiktok/pixelCode"),
        "ttclid": user.get("ttclid"), "clientId": user.get("gaClientId"),
    });
    let mut sends: Vec<(String, Option<String>, Value)> = Vec::new();
    if truthy(config.pointer("/platforms/meta/enabled"))
        && let Some(dests) = tokens.get("metaDestinations").and_then(Value::as_array)
    {
        for d in dests {
            if let Ok(payload) = domain::meta_capi_payload(ev, &opts) {
                sends.push((
                    format!(
                        "https://graph.facebook.com/v21.0/{}/events?access_token={}",
                        s(d.get("pixelId")),
                        s(d.get("accessToken"))
                    ),
                    None,
                    payload,
                ));
            }
        }
    }
    if truthy(config.pointer("/platforms/tiktok/enabled"))
        && let Some(token) = tokens.get("tiktokAccessToken").and_then(Value::as_str)
        && config
            .pointer("/platforms/tiktok/pixelCode")
            .is_some_and(|v| !v.is_null())
        && let Ok(payload) = domain::tiktok_payload(ev, &opts)
    {
        sends.push((
            "https://business-api.tiktok.com/open_api/v1.3/event/track/".into(),
            Some(token.to_string()),
            payload,
        ));
    }
    if truthy(config.pointer("/platforms/ga4/enabled"))
        && let Some(secret) = tokens.get("ga4ApiSecret").and_then(Value::as_str)
        && let Some(mid) = config
            .pointer("/platforms/ga4/measurementId")
            .and_then(Value::as_str)
        && let Ok(payload) = domain::ga4_payload(ev, &opts)
    {
        sends.push((
            format!("https://www.google-analytics.com/mp/collect?measurement_id={mid}&api_secret={secret}"),
            None,
            payload,
        ));
    }
    let mut statuses = Vec::new();
    for (url, token, payload) in sends {
        let mut req = app.http.post(&url).json(&payload);
        if let Some(t) = token {
            req = req.header("access-token", t);
        }
        match req.send().await {
            Ok(r) => statuses.push(json!(r.status().as_u16())),
            Err(_) => statuses.push(json!("error")),
        }
    }
    statuses
}

fn seed_custom_shop(app: &App) {
    let shop = std::env::var("SHOP_DOMAIN").unwrap_or_default();
    let token = std::env::var("SHOPIFY_ADMIN_TOKEN").unwrap_or_default();
    if shop.is_empty() || token.is_empty() || !is_valid_shop_domain(&shop) {
        return;
    }
    let prev = app.entry(&shop).unwrap_or_else(|| json!({}));
    let settings = if prev.get("settings").is_some_and(|v| !v.is_null()) {
        normalize_settings(prev.get("settings").unwrap_or(&Value::Null), &app.env.raw)
    } else {
        let mut st = default_settings(&app.env.raw);
        if std::env::var("TRACKING_BUILTIN_OFF_CONFIRMED").as_deref() == Ok("true") {
            st["tracking"]["builtInDataSharingOffConfirmed"] = json!(true);
            st["tracking"]["confirmedAt"] = json!(now_iso8601());
            st["tracking"]["confirmedBy"] = json!("env-operator-attestation");
            st["tracking"]["enabled"] =
                json!(std::env::var("TRACKING_ENABLED").as_deref() == Ok("true"));
        }
        st
    };
    let (base, store, secret) = (
        std::env::var("ECOMATE_API_BASE").unwrap_or_default(),
        std::env::var("ECOMATE_STORE_ID").unwrap_or_default(),
        std::env::var("ECOMATE_BRIDGE_SECRET").unwrap_or_default(),
    );
    let mut entry = prev.as_object().cloned().unwrap_or_default();
    entry.insert("shop".into(), json!(shop));
    entry.insert("accessToken".into(), json!(token));
    entry.insert(
        "ecomate".into(),
        if !base.is_empty() && !store.is_empty() && !secret.is_empty() {
            json!({ "baseUrl": base, "storeId": store, "secret": secret })
        } else {
            prev.get("ecomate").cloned().unwrap_or(Value::Null)
        },
    );
    entry.insert("settings".into(), settings);
    if let Ok(mut inner) = app.inner.lock() {
        let _ = inner
            .registry
            .set(&shop, &Value::Object(entry), &now_iso8601());
    }
}

#[tokio::main]
async fn main() {
    let args: Vec<String> = std::env::args().collect();
    if args.iter().any(|a| a == "--healthcheck") {
        let port = std::env::var("PORT").unwrap_or_else(|_| "3000".into());
        let ok = reqwest::get(format!("http://127.0.0.1:{port}/health"))
            .await
            .map(|r| r.status().is_success())
            .unwrap_or(false);
        std::process::exit(if ok { 0 } else { 1 });
    }
    let env = Env::from_process();
    let registry = match ShopRegistry::open_with_key_str(
        std::env::var("SHOP_REGISTRY_FILE").unwrap_or_else(|_| "./data/shops.enc.json".into()),
        &std::env::var("SHOP_REGISTRY_KEY").unwrap_or_default(),
    ) {
        Ok(r) => r,
        Err(e) => {
            eprintln!("ecomate-shopify-app failed to start: {e}");
            std::process::exit(1);
        }
    };
    let app = App {
        auth: Arc::new(ShopifyAppAuth::new(&env.api_key, &env.api_secret)),
        env,
        http: reqwest::Client::new(),
        inner: Arc::new(Mutex::new(Inner {
            registry,
            config_cache: HashMap::new(),
            cod_ip: commerce::RateLimiter::new(10, 600_000),
            cod_phone: commerce::RateLimiter::new(5, 600_000),
            cod_lead: commerce::RateLimiter::new(20, 600_000),
            track_ip: commerce::RateLimiter::new(20, 600_000),
            track_phone: commerce::RateLimiter::new(10, 600_000),
            idempotency: commerce::IdempotencyStore::default(),
        })),
    };
    seed_custom_shop(&app);
    // Periodic config re-sync (Node SYNC_INTERVAL_MS, default 6h).
    let sync_ms: u64 = std::env::var("SYNC_INTERVAL_MS")
        .ok()
        .and_then(|v| v.parse().ok())
        .unwrap_or(21_600_000);
    if sync_ms > 0 {
        let app2 = app.clone();
        tokio::spawn(async move {
            loop {
                tokio::time::sleep(Duration::from_millis(sync_ms)).await;
                let shops = app2
                    .inner
                    .lock()
                    .map(|i| i.registry.list())
                    .unwrap_or_default();
                for shop in shops {
                    if let Some(entry) = app2.entry(&shop)
                        && entry.get("ecomate").is_some_and(|v| !v.is_null())
                        && entry.get("accessToken").is_some_and(|v| !v.is_null())
                    {
                        let _ = app2.sync_shop(&entry).await;
                    }
                }
            }
        });
    }
    let port: u16 = std::env::var("PORT")
        .ok()
        .and_then(|v| v.parse().ok())
        .unwrap_or(3000);
    let router = Router::new().fallback(any(handle)).with_state(app);
    let listener = match tokio::net::TcpListener::bind(("0.0.0.0", port)).await {
        Ok(l) => l,
        Err(e) => {
            eprintln!("ecomate-shopify-app failed to start: {e}");
            std::process::exit(1);
        }
    };
    println!("ecomate-shopify-app listening on {port}");
    let _ = axum::serve(listener, router).await;
}
