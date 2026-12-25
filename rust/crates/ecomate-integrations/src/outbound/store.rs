//! Shopify/WooCommerce store adapters (wave 19a). Node evidence:
//! stores/providers/{provider.contract,base-provider,
//! shopify.provider,woocommerce.provider,webhook-crypto}.ts and
//! stores/oauth/{store-oauth-state,store-oauth.service}.ts.
//! Secrets arrive decrypted via caller's cipher seam, travel only in
//! headers (Woo Basic, Shopify X-Shopify-Access-Token) or the token
//! exchange form body — never URLs, never logged, Debug redacted.
//! 15s timeout (task pin; Node Woo used 30s — named divergence).
//! No token cache: every Shopify probe exchanges fresh, which is
//! Node testConnection forceRefresh semantics. Expiring offline
//! token refresh + rotated-pair persistence NOT ported (named gap):
//! stored oauthAccessToken is used as-is, a 401 surfaces honestly.
//! Capabilities object omitted from test_connection (named gap).

use std::collections::HashMap;
use std::time::Duration;

use base64::Engine as _;
use hmac::{Hmac, KeyInit, Mac};
use serde_json::{Value, json};
use sha2::Sha256;

use super::provider::{ProviderError, redact_secrets, urlenc};

/// Shopify Admin API pin (Node SHOPIFY_API_VERSION).
pub const SHOPIFY_API_VERSION: &str = "2026-10";
/// OAuth state TTL (Node OAUTH_STATE_TTL_MS).
pub const OAUTH_STATE_TTL_MS: i64 = 15 * 60 * 1000;
/// Shopify authorize scopes (Node SHOPIFY_OAUTH_SCOPES).
pub const SHOPIFY_OAUTH_SCOPES: [&str; 11] = [
    "read_products",
    "write_products",
    "read_orders",
    "write_orders",
    "read_fulfillments",
    "write_fulfillments",
    "read_merchant_managed_fulfillment_orders",
    "write_merchant_managed_fulfillment_orders",
    "read_inventory",
    "write_inventory",
    "read_locations",
];

pub(crate) fn bad(msg: impl Into<String>) -> ProviderError {
    ProviderError(msg.into())
}
pub(crate) type SResult = Result<Value, ProviderError>;

/// Decrypted store secrets (Node StoreWithSecrets.secrets).
#[derive(Clone, Default)]
pub struct StoreSecrets {
    /// Field map; values are secrets — never log.
    pub fields: HashMap<String, String>,
}
impl std::fmt::Debug for StoreSecrets {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("StoreSecrets")
            .field("keys", &self.fields.keys().collect::<Vec<_>>())
            .finish()
    }
}
impl StoreSecrets {
    /// From decrypted credential JSON (string values only).
    pub fn from_value(v: &Value) -> Self {
        let mut fields = HashMap::new();
        if let Some(o) = v.as_object() {
            for (k, val) in o {
                if let Some(s) = val.as_str()
                    && !s.is_empty()
                {
                    fields.insert(k.clone(), s.to_string());
                }
            }
        }
        Self { fields }
    }
    /// Trimmed non-empty field.
    pub fn get(&self, key: &str) -> Option<&str> {
        self.fields
            .get(key)
            .map(|v| v.trim())
            .filter(|v| !v.is_empty())
    }
    /// Insert/overwrite (shop fallback from domainNormalised).
    pub fn set(&mut self, key: &str, value: String) {
        self.fields.insert(key.into(), value);
    }
}

fn setting(settings: &Value, key: &str) -> Option<String> {
    settings
        .get(key)
        .and_then(Value::as_str)
        .map(|v| v.trim().to_string())
        .filter(|v| !v.is_empty())
}
/// Node connectionFromProbe mapping.
pub fn connection_from_probe(
    status: u16,
    provider_store_id: Option<String>,
    media_reachable: Option<bool>,
    api_version: Option<Value>,
) -> Value {
    let mut out = match status {
        200 => json!({"reachable": true, "authenticated": true, "permissionsOk": true}),
        403 => json!({"reachable": true, "authenticated": true, "permissionsOk": false}),
        _ => json!({"reachable": status == 401 || status > 0,
                     "authenticated": false, "permissionsOk": false}),
    };
    if status == 200
        && let Some(id) = provider_store_id
    {
        out["providerStoreId"] = json!(id);
    }
    if let Some(m) = media_reachable {
        out["mediaReachable"] = json!(m);
    }
    if let Some(v) = api_version {
        out["apiVersion"] = v;
    }
    out
}
fn unreachable() -> Value {
    json!({"reachable": false, "authenticated": false, "permissionsOk": false})
}
fn provider_http_error(slug: &str, path: &str, status: u16, body: &str) -> ProviderError {
    // Node toProviderError shape; body redacted + capped 300.
    let shown = redact_secrets(body);
    bad(format!(
        "[{slug}] {path} → http-{status}: {}",
        shown.chars().take(300).collect::<String>()
    ))
}

/// Store provider contract (subset: probe/product/order reads).
#[async_trait::async_trait]
pub trait StoreProvider: Send + Sync {
    /// Node slug: shopify | woocommerce.
    fn slug(&self) -> &'static str;
    /// Authenticated connection probe (Node testConnection).
    async fn test_connection(&self, secrets: &StoreSecrets, settings: &Value) -> SResult;
    /// Single remote product raw body (Node fetchProduct).
    async fn fetch_product(
        &self,
        secrets: &StoreSecrets,
        settings: &Value,
        remote_id: &str,
    ) -> SResult;
    /// Remote orders page (Node fetchOrders).
    async fn fetch_orders(
        &self,
        secrets: &StoreSecrets,
        settings: &Value,
        query: &FetchOrders,
    ) -> SResult;
    /// Remote products page (Node listProducts; Shopify = loud stub).
    async fn list_products(
        &self,
        secrets: &StoreSecrets,
        settings: &Value,
        query: &ListProducts,
    ) -> SResult;
    /// First-contact SKU lookup (Node findBySku) → providerId.
    async fn find_by_sku(
        &self,
        secrets: &StoreSecrets,
        settings: &Value,
        sku: &str,
    ) -> Result<Option<String>, ProviderError>;
    /// Idempotent webhook registration (Node ensureWebhooks):
    /// list, create missing topics for callback, reactivate ours.
    /// Default unwired = loud error, never fake registered.
    async fn ensure_webhooks(
        &self,
        _secrets: &StoreSecrets,
        _settings: &Value,
        _req: &super::store_write::WebhookEnsure,
    ) -> SResult {
        Err(bad(format!(
            "[{}] ensureWebhooks not implemented",
            self.slug()
        )))
    }
    /// Create/update remote product (Node upsertProduct) from
    /// canonical EcoMate fields; returns {externalId, provider}.
    /// Default unwired = loud error, never fake pushed.
    async fn upsert_product(
        &self,
        _secrets: &StoreSecrets,
        _settings: &Value,
        _req: &super::store_write::UpsertProduct,
    ) -> SResult {
        Err(bad(format!(
            "[{}] upsertProduct not implemented",
            self.slug()
        )))
    }
}

/// fetchOrders options (Node contract).
#[derive(Debug, Default)]
pub struct FetchOrders {
    /// Window start ISO.
    pub since: String,
    /// Window end ISO.
    pub until: String,
    /// Provider status filter.
    pub status: Vec<String>,
    /// 1-based page (Woo).
    pub page: i64,
    /// Page size.
    pub page_size: i64,
    /// Opaque cursor (Shopify page_info).
    pub cursor: Option<String>,
}
/// listProducts options (Node contract).
#[derive(Debug, Default)]
pub struct ListProducts {
    /// 1-based page.
    pub page: i64,
    /// Page size (Woo caps 100).
    pub page_size: i64,
    /// Modified-after ISO (incremental).
    pub modified_after: Option<String>,
    /// Provider statuses (default publish+draft on Woo).
    pub status: Vec<String>,
    /// Explicit remote ids.
    pub include: Vec<String>,
    /// Free-text search.
    pub search: Option<String>,
}

pub(crate) struct Http {
    client: reqwest::Client,
}
impl Http {
    pub(crate) fn new() -> Self {
        let client = reqwest::Client::builder()
            .timeout(Duration::from_secs(15))
            .build()
            .unwrap_or_default();
        Self { client }
    }
    /// (status, headers lower-cased, body text); transport = Err.
    pub(crate) async fn call(
        &self,
        method: reqwest::Method,
        url: &str,
        headers: &[(&str, String)],
        body: Option<Value>,
        form: Option<Vec<(&str, String)>>,
    ) -> Result<(u16, HashMap<String, String>, String), ProviderError> {
        let mut req = self.client.request(method, url);
        for (k, v) in headers {
            req = req.header(*k, v);
        }
        if let Some(b) = body {
            req = req.json(&b);
        }
        if let Some(f) = form {
            // reqwest `form` feature not in workspace pin: encode
            // manually (URLSearchParams semantics, Node parity).
            let encoded = f
                .iter()
                .map(|(k, v)| format!("{}={}", form_encode(k), form_encode(v)))
                .collect::<Vec<_>>()
                .join("&");
            req = req.body(encoded);
        }
        let res = req
            .send()
            .await
            .map_err(|e| bad(format!("store API request failed: {}", e.without_url())))?;
        let status = res.status().as_u16();
        let headers = res
            .headers()
            .iter()
            .filter_map(|(k, v)| {
                v.to_str()
                    .ok()
                    .map(|v| (k.as_str().to_lowercase(), v.to_string()))
            })
            .collect();
        let text = res.text().await.unwrap_or_default();
        Ok((status, headers, text))
    }
    pub(crate) async fn probe(
        &self,
        url: &str,
        headers: &[(&str, String)],
    ) -> Option<(u16, HashMap<String, String>, Value)> {
        let (status, headers, text) = self
            .call(reqwest::Method::GET, url, headers, None, None)
            .await
            .ok()?;
        let body = serde_json::from_str(&text).unwrap_or(Value::Null);
        Some((status, headers, body))
    }
    async fn media_preflight(&self, settings: &Value) -> Option<bool> {
        let url = setting(settings, "mediaProbeUrl")?;
        match self.client.head(&url).send().await {
            Ok(res) => Some(res.status().is_success()),
            Err(_) => Some(false),
        }
    }
    pub(crate) async fn media_preflight_url(&self, url: &str) -> Option<bool> {
        match self.client.head(url).send().await {
            Ok(res) => Some(res.status().is_success()),
            Err(_) => Some(false),
        }
    }
}

// ── WooCommerce ───────────────────────────────────────────────────

/// WooCommerce adapter (Basic auth header, wc/v3).
pub struct WooStore {
    http: Http,
}
impl Default for WooStore {
    fn default() -> Self {
        Self::new()
    }
}
impl WooStore {
    /// Build (15s timeout).
    pub fn new() -> Self {
        Self { http: Http::new() }
    }
    fn ctx(
        &self,
        secrets: &StoreSecrets,
        settings: &Value,
    ) -> Result<(String, String), ProviderError> {
        let base = secrets
            .get("baseUrl")
            .map(str::to_string)
            .or_else(|| setting(settings, "baseUrl"))
            .unwrap_or_default()
            .trim_end_matches('/')
            .to_string();
        let (Some(key), Some(secret)) = (secrets.get("consumerKey"), secrets.get("consumerSecret"))
        else {
            return Err(bad(
                "[woocommerce] missing connection settings (baseUrl/consumerKey/consumerSecret)",
            ));
        };
        if base.is_empty() {
            return Err(bad(
                "[woocommerce] missing connection settings (baseUrl/consumerKey/consumerSecret)",
            ));
        }
        let basic = base64::engine::general_purpose::STANDARD.encode(format!("{key}:{secret}"));
        Ok((base, format!("Basic {basic}")))
    }
    async fn woo(
        &self,
        secrets: &StoreSecrets,
        settings: &Value,
        method: reqwest::Method,
        path: &str,
    ) -> Result<(Value, HashMap<String, String>), ProviderError> {
        self.woo_body(secrets, settings, method, path, None).await
    }
    pub(crate) async fn woo_body(
        &self,
        secrets: &StoreSecrets,
        settings: &Value,
        method: reqwest::Method,
        path: &str,
        body: Option<Value>,
    ) -> Result<(Value, HashMap<String, String>), ProviderError> {
        let (base, auth) = self.ctx(secrets, settings)?;
        let (status, headers, text) = self
            .http
            .call(
                method.clone(),
                &format!("{base}/wp-json/wc/v3{path}"),
                &[
                    ("Authorization", auth),
                    ("Content-Type", "application/json".into()),
                ],
                body,
                None,
            )
            .await?;
        if !(200..300).contains(&status) {
            return Err(provider_http_error(
                "woocommerce",
                &format!("{} {path}", method.as_str()),
                status,
                &text,
            ));
        }
        let data = serde_json::from_str(&text).unwrap_or(Value::Null);
        Ok((data, headers))
    }
}
#[async_trait::async_trait]
impl StoreProvider for WooStore {
    fn slug(&self) -> &'static str {
        "woocommerce"
    }
    async fn test_connection(&self, secrets: &StoreSecrets, settings: &Value) -> SResult {
        let Ok((base, auth)) = self.ctx(secrets, settings) else {
            return Ok(unreachable());
        };
        let Some((status, _h, body)) = self
            .http
            .probe(
                &format!("{base}/wp-json/wc/v3/system_status"),
                &[("Authorization", auth)],
            )
            .await
        else {
            return Ok(unreachable());
        };
        let provider_store_id = body
            .get("settings")
            .and_then(|s| s.get("site_url"))
            .and_then(Value::as_str)
            .map(str::to_string);
        Ok(connection_from_probe(
            status,
            provider_store_id,
            self.http.media_preflight(settings).await,
            None,
        ))
    }
    async fn fetch_product(
        &self,
        secrets: &StoreSecrets,
        settings: &Value,
        remote_id: &str,
    ) -> SResult {
        Ok(self
            .woo(
                secrets,
                settings,
                reqwest::Method::GET,
                &format!("/products/{}", urlenc(remote_id)),
            )
            .await?
            .0)
    }
    async fn fetch_orders(
        &self,
        secrets: &StoreSecrets,
        settings: &Value,
        q: &FetchOrders,
    ) -> SResult {
        let mut path = format!(
            "/orders?after={}&before={}&page={}&per_page={}",
            urlenc(&q.since),
            urlenc(&q.until),
            q.page.max(1),
            q.page_size
        );
        if !q.status.is_empty() {
            path += &format!("&status={}", urlenc(&q.status.join(",")));
        }
        let (data, _h) = self
            .woo(secrets, settings, reqwest::Method::GET, &path)
            .await?;
        let orders = data.as_array().cloned().unwrap_or_default();
        let has_more = orders.len() as i64 == q.page_size;
        Ok(json!({"orders": orders, "hasMore": has_more}))
    }
    async fn list_products(
        &self,
        secrets: &StoreSecrets,
        settings: &Value,
        q: &ListProducts,
    ) -> SResult {
        let page = q.page.max(1);
        let per_page = q.page_size.clamp(1, 100);
        let mut statuses: Vec<String> = Vec::new();
        for s in if q.status.is_empty() {
            vec!["publish".into(), "draft".into()]
        } else {
            q.status.clone()
        } {
            if !statuses.contains(&s) {
                statuses.push(s);
            }
        }
        // One request per status (Woo rejects comma-joined status).
        let mut seen: Vec<String> = Vec::new();
        let mut products: Vec<Value> = Vec::new();
        let mut totals: Vec<i64> = Vec::new();
        let mut total_pages: Vec<i64> = Vec::new();
        let mut any_full = false;
        for status in &statuses {
            let mut path = format!(
                "/products?page={page}&per_page={per_page}&status={}",
                urlenc(status)
            );
            if let Some(m) = &q.modified_after {
                path += &format!("&modified_after={}&orderby=modified&order=asc", urlenc(m));
            }
            for id in q.include.iter().take(per_page as usize) {
                path += &format!("&include[]={}", urlenc(id));
            }
            if let Some(search) = q.search.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
                path += &format!("&search={}", urlenc(search));
            }
            let (data, headers) = self
                .woo(secrets, settings, reqwest::Method::GET, &path)
                .await?;
            if let Some(t) = headers.get("x-wp-total").and_then(|v| v.parse().ok()) {
                totals.push(t);
            }
            if let Some(t) = headers.get("x-wp-totalpages").and_then(|v| v.parse().ok()) {
                total_pages.push(t);
            }
            let list = data.as_array().cloned().unwrap_or_default();
            if list.len() as i64 == per_page {
                any_full = true;
            }
            for p in list {
                let id = p
                    .get("id")
                    .map(|v| match v {
                        Value::String(s) => s.clone(),
                        other => other.to_string(),
                    })
                    .unwrap_or_default();
                if !id.is_empty() {
                    if seen.contains(&id) {
                        continue;
                    }
                    seen.push(id);
                }
                products.push(p);
            }
        }
        let has_more = if total_pages.len() == statuses.len() && !total_pages.is_empty() {
            page < *total_pages.iter().max().unwrap_or(&0)
        } else {
            any_full
        };
        let mut out = json!({"products": products, "hasMore": has_more});
        if totals.len() == statuses.len() && !totals.is_empty() {
            out["total"] = json!(totals.iter().sum::<i64>());
        }
        Ok(out)
    }
    async fn find_by_sku(
        &self,
        secrets: &StoreSecrets,
        settings: &Value,
        sku: &str,
    ) -> Result<Option<String>, ProviderError> {
        let (data, _h) = self
            .woo(
                secrets,
                settings,
                reqwest::Method::GET,
                &format!("/products?sku={}&per_page=1", urlenc(sku)),
            )
            .await?;
        Ok(data
            .as_array()
            .and_then(|a| a.first())
            .and_then(|p| p.get("id"))
            .map(|id| match id {
                Value::String(s) => s.clone(),
                other => other.to_string(),
            }))
    }
    async fn ensure_webhooks(
        &self,
        secrets: &StoreSecrets,
        settings: &Value,
        req: &super::store_write::WebhookEnsure,
    ) -> SResult {
        super::store_write::woo_ensure_webhooks(self, secrets, settings, req).await
    }
    async fn upsert_product(
        &self,
        secrets: &StoreSecrets,
        settings: &Value,
        req: &super::store_write::UpsertProduct,
    ) -> SResult {
        super::store_write::woo_upsert_product(self, secrets, settings, req).await
    }
}

// ── Shopify ───────────────────────────────────────────────────────

/// Shopify adapter (client-credentials or OAuth offline token).
pub struct ShopifyStore {
    http: Http,
}
impl Default for ShopifyStore {
    fn default() -> Self {
        Self::new()
    }
}
impl ShopifyStore {
    /// Build (15s timeout).
    pub fn new() -> Self {
        Self { http: Http::new() }
    }
    fn shop(&self, secrets: &StoreSecrets, settings: &Value) -> Result<String, ProviderError> {
        if secrets.get("accessToken").is_some() {
            return Err(bad(
                "[shopify] client credentials required: reconnect with Client ID + Client Secret (Client Credentials Grant)",
            ));
        }
        let raw = secrets
            .get("shop")
            .map(str::to_string)
            .or_else(|| setting(settings, "shop"))
            .unwrap_or_default();
        let shop = raw
            .trim()
            .trim_start_matches("https://")
            .trim_start_matches("http://")
            .trim_end_matches('/')
            .to_string();
        let has_oauth = secrets.get("oauthAccessToken").is_some();
        let has_client = secrets.get("clientId").is_some() && secrets.get("clientSecret").is_some();
        if shop.is_empty() || (!has_oauth && !has_client) {
            return Err(bad(
                "[shopify] missing connection settings (shop/clientId/clientSecret)",
            ));
        }
        Ok(shop)
    }
    /// Bearer: OAuth offline token as-is, else fresh client-credentials
    /// exchange (form body carries secret; never URL/log).
    async fn token(
        &self,
        secrets: &StoreSecrets,
        settings: &Value,
    ) -> Result<String, ProviderError> {
        let shop = self.shop(secrets, settings)?;
        if let Some(t) = secrets.get("oauthAccessToken") {
            return Ok(t.to_string());
        }
        let (id, secret) = (
            secrets.get("clientId").unwrap_or_default(),
            secrets.get("clientSecret").unwrap_or_default(),
        );
        let (status, _h, text) = self
            .http
            .call(
                reqwest::Method::POST,
                &format!("https://{shop}/admin/oauth/access_token"),
                &[("Content-Type", "application/x-www-form-urlencoded".into())],
                None,
                Some(vec![
                    ("grant_type", "client_credentials".into()),
                    ("client_id", id.into()),
                    ("client_secret", secret.into()),
                ]),
            )
            .await
            .map_err(|e| bad(format!("[shopify] token exchange failed: {}", e.0)))?;
        let parsed: Value = serde_json::from_str(&text).unwrap_or(Value::Null);
        if !(200..300).contains(&status) {
            let detail = redact_secrets(&parsed.to_string());
            let lower = detail.to_lowercase();
            if lower.contains("invalid_client") || lower.contains("shop_not_permitted") {
                return Err(bad(format!(
                    "[shopify] token exchange failed (org mismatch): the app and the store must belong to the same Shopify Dev Dashboard organization (verify the Client ID/Secret belong to an app in the store's org) — {}",
                    detail.chars().take(300).collect::<String>()
                )));
            }
            if let Some(code) = oauth_error_code(&text) {
                return Err(bad(format!(
                    "[shopify] token exchange refused: {code} — install the app on the store (same Dev Dashboard organization) and check the stored Client ID/Secret match the installed app (reconnect with the values from the store admin), then retry"
                )));
            }
            return Err(bad(format!(
                "[shopify] token exchange → http-{status}: {}",
                detail.chars().take(300).collect::<String>()
            )));
        }
        parsed
            .get("access_token")
            .and_then(Value::as_str)
            .map(str::to_string)
            .ok_or_else(|| bad("[shopify] token exchange returned no access_token"))
    }
    async fn rest(
        &self,
        secrets: &StoreSecrets,
        settings: &Value,
        method: reqwest::Method,
        path: &str,
    ) -> Result<(Value, HashMap<String, String>), ProviderError> {
        self.rest_body(secrets, settings, method, path, None).await
    }
    pub(crate) async fn rest_body(
        &self,
        secrets: &StoreSecrets,
        settings: &Value,
        method: reqwest::Method,
        path: &str,
        body: Option<Value>,
    ) -> Result<(Value, HashMap<String, String>), ProviderError> {
        let shop = self.shop(secrets, settings)?;
        let token = self.token(secrets, settings).await?;
        let (status, headers, text) = self
            .http
            .call(
                method.clone(),
                &format!("https://{shop}/admin/api/{SHOPIFY_API_VERSION}{path}"),
                &[
                    ("X-Shopify-Access-Token", token),
                    ("Content-Type", "application/json".into()),
                ],
                body,
                None,
            )
            .await?;
        if !(200..300).contains(&status) {
            return Err(provider_http_error(
                "shopify",
                &format!("{} {path}", method.as_str()),
                status,
                &text,
            ));
        }
        Ok((serde_json::from_str(&text).unwrap_or(Value::Null), headers))
    }
    /// Authorization-code exchange (Node exchangeAuthorizationCode):
    /// form code+expiring=1+client_id+client_secret, no grant_type.
    pub async fn exchange_authorization_code(
        &self,
        shop: &str,
        client_id: &str,
        client_secret: &str,
        code: &str,
    ) -> SResult {
        let shop = shop
            .trim()
            .trim_start_matches("https://")
            .trim_start_matches("http://")
            .trim_end_matches('/');
        if shop.is_empty() || client_id.is_empty() || client_secret.is_empty() || code.is_empty() {
            return Err(bad(
                "[shopify] missing OAuth authorization-code exchange settings",
            ));
        }
        let (status, _h, text) = self
            .http
            .call(
                reqwest::Method::POST,
                &format!("https://{shop}/admin/oauth/access_token"),
                &[("Content-Type", "application/x-www-form-urlencoded".into())],
                None,
                Some(vec![
                    ("code", code.into()),
                    ("expiring", "1".into()),
                    ("client_id", client_id.into()),
                    ("client_secret", client_secret.into()),
                ]),
            )
            .await?;
        let parsed: Value = serde_json::from_str(&text).unwrap_or(Value::Null);
        let token = parsed.get("access_token").and_then(Value::as_str);
        if !(200..300).contains(&status) || token.is_none() {
            let err = parsed
                .get("error")
                .and_then(Value::as_str)
                .unwrap_or("unknown");
            return Err(bad(format!(
                "[shopify] authorization-code exchange refused shopify_error={err} http-{status}"
            )));
        }
        let mut out = json!({"accessToken": token.unwrap_or_default()});
        for (from, to) in [
            ("scope", "scope"),
            ("refresh_token", "refreshToken"),
            ("expires_in", "expiresIn"),
            ("refresh_token_expires_in", "refreshTokenExpiresIn"),
        ] {
            if let Some(v) = parsed.get(from) {
                out[to] = v.clone();
            }
        }
        Ok(out)
    }
    /// Shop identity via REST shop.json (Node used GraphQL shop;
    /// REST carries same name/myshopify_domain — named divergence).
    pub async fn fetch_shop_identity(&self, shop: &str, access_token: &str) -> SResult {
        let shop = shop
            .trim()
            .trim_start_matches("https://")
            .trim_end_matches('/');
        let (status, _h, text) = self
            .http
            .call(
                reqwest::Method::GET,
                &format!("https://{shop}/admin/api/{SHOPIFY_API_VERSION}/shop.json"),
                &[("X-Shopify-Access-Token", access_token.into())],
                None,
                None,
            )
            .await?;
        if !(200..300).contains(&status) {
            return Err(provider_http_error(
                "shopify",
                "GET /shop.json",
                status,
                &text,
            ));
        }
        let body: Value = serde_json::from_str(&text).unwrap_or(Value::Null);
        let node = body.get("shop").cloned().unwrap_or_else(|| json!({}));
        Ok(json!({
            "name": node.get("name").cloned().unwrap_or(Value::Null),
            "myshopifyDomain": node.get("myshopify_domain").cloned().unwrap_or(Value::Null),
        }))
    }
}
fn oauth_error_code(html: &str) -> Option<String> {
    let at = html.find("Oauth error ")? + "Oauth error ".len();
    let code: String = html[at..]
        .chars()
        .take_while(|c| c.is_ascii_alphanumeric() || *c == '_')
        .collect();
    if code.is_empty() { None } else { Some(code) }
}
#[async_trait::async_trait]
impl StoreProvider for ShopifyStore {
    fn slug(&self) -> &'static str {
        "shopify"
    }
    async fn test_connection(&self, secrets: &StoreSecrets, settings: &Value) -> SResult {
        // Legacy static token: loud reconnect (Node throws 400 upstream).
        if secrets.get("accessToken").is_some() {
            return Err(bad(
                "[shopify] client credentials required: reconnect with Client ID + Client Secret (Client Credentials Grant)",
            ));
        }
        let Ok(shop) = self.shop(secrets, settings) else {
            return Ok(unreachable());
        };
        // Node requires clientId/Secret present even for OAuth rows
        // (stored OAuth credentials carry the app pair).
        if (secrets.get("clientId").is_none() || secrets.get("clientSecret").is_none())
            && secrets.get("oauthAccessToken").is_none()
        {
            return Ok(unreachable());
        }
        let token = match self.token(secrets, settings).await {
            Ok(t) => t,
            Err(e) => {
                // Permanent refusals surface loud; transport = unreachable.
                if e.0.contains("org mismatch")
                    || e.0.contains("token exchange refused")
                    || e.0.contains("client credentials required")
                {
                    return Err(e);
                }
                return Ok(unreachable());
            }
        };
        let Some((status, headers, body)) = self
            .http
            .probe(
                &format!("https://{shop}/admin/api/{SHOPIFY_API_VERSION}/shop.json"),
                &[("X-Shopify-Access-Token", token.clone())],
            )
            .await
        else {
            return Ok(unreachable());
        };
        let node = body.get("shop");
        let provider_store_id = node
            .and_then(|n| n.get("myshopify_domain"))
            .and_then(Value::as_str)
            .map(str::to_string)
            .or_else(|| {
                node.and_then(|n| n.get("id")).map(|id| {
                    format!(
                        "shop:{}",
                        match id {
                            Value::String(s) => s.clone(),
                            other => other.to_string(),
                        }
                    )
                })
            });
        let served = headers.get("x-shopify-api-version").cloned();
        let mut api_version = json!({"requested": SHOPIFY_API_VERSION,
            "fallForward": served.as_deref().is_some_and(|v| v != SHOPIFY_API_VERSION)});
        if let Some(v) = served {
            api_version["served"] = json!(v);
        }
        let mut result = connection_from_probe(
            status,
            provider_store_id,
            self.http.media_preflight(settings).await,
            Some(api_version),
        );
        if result.get("authenticated").and_then(Value::as_bool) == Some(true) {
            // Best-effort webhook-list probe; never fails connection.
            if let Ok((s, _h, _t)) = self
                .http
                .call(
                    reqwest::Method::GET,
                    &format!(
                        "https://{shop}/admin/api/{SHOPIFY_API_VERSION}/webhooks.json?limit=1"
                    ),
                    &[("X-Shopify-Access-Token", token)],
                    None,
                    None,
                )
                .await
            {
                result["webhooksOk"] = json!((200..300).contains(&s));
            }
        }
        Ok(result)
    }
    async fn fetch_product(
        &self,
        secrets: &StoreSecrets,
        settings: &Value,
        remote_id: &str,
    ) -> SResult {
        // Node Shopify fetchProduct inherits base stub (Woo-only v1);
        // REST read exists for readProductFields. Return product node.
        let (data, _h) = self
            .rest(
                secrets,
                settings,
                reqwest::Method::GET,
                &format!("/products/{}.json", urlenc(remote_id)),
            )
            .await?;
        Ok(data.get("product").cloned().unwrap_or(data))
    }
    async fn fetch_orders(
        &self,
        secrets: &StoreSecrets,
        settings: &Value,
        q: &FetchOrders,
    ) -> SResult {
        let limit = q.page_size.clamp(1, 250);
        let mut path = format!("/orders.json?limit={limit}");
        if let Some(cursor) = &q.cursor {
            path += &format!("&page_info={}", urlenc(cursor));
        } else {
            path += &format!(
                "&status=any&created_at_min={}&created_at_max={}&fields={}",
                urlenc(&q.since),
                urlenc(&q.until),
                "id,name,financial_status,fulfillment_status,cancelled_at,cancel_reason,total_price,currency,created_at,updated_at,line_items,customer,phone,email,shipping_address,billing_address,note,note_attributes,shipping_lines,browser_ip,client_details"
            );
            if !q.status.is_empty() {
                path += &format!("&financial_status={}", urlenc(&q.status.join(",")));
            }
        }
        let (data, headers) = self
            .rest(secrets, settings, reqwest::Method::GET, &path)
            .await?;
        let orders: Vec<Value> = data
            .get("orders")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default()
            .into_iter()
            .map(|mut o| {
                if let Some(ip) = extract_buyer_ip(&o) {
                    o["buyerIp"] = json!(ip);
                }
                o
            })
            .collect();
        let next = headers.get("link").and_then(|l| next_page_info(l));
        let mut out = json!({"orders": orders, "hasMore": next.is_some()});
        if let Some(n) = next {
            out["nextCursor"] = json!(n);
        }
        Ok(out)
    }
    async fn list_products(
        &self,
        _secrets: &StoreSecrets,
        _settings: &Value,
        _q: &ListProducts,
    ) -> SResult {
        // Node: Shopify inherits loud base stub (import Woo-only v1).
        Err(bad("[shopify] listProducts not implemented"))
    }
    async fn find_by_sku(
        &self,
        secrets: &StoreSecrets,
        settings: &Value,
        sku: &str,
    ) -> Result<Option<String>, ProviderError> {
        // GraphQL productVariants sku search, exact-match filter;
        // REST scan fallback for search-unsafe SKUs / GraphQL failure.
        let search_safe = sku
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || "._/-".contains(c));
        let shop = self.shop(secrets, settings)?;
        let token = self.token(secrets, settings).await?;
        let escaped = sku.replace('\\', "\\\\").replace('\'', "\\'");
        let gql = self
            .http
            .call(
                reqwest::Method::POST,
                &format!("https://{shop}/admin/api/{SHOPIFY_API_VERSION}/graphql.json"),
                &[
                    ("X-Shopify-Access-Token", token),
                    ("Content-Type", "application/json".into()),
                ],
                Some(json!({
                    "query": "query ($q: String!) { productVariants(first: 10, query: $q) { nodes { sku product { id } } } }",
                    "variables": {"q": format!("sku:'{escaped}'")},
                })),
                None,
            )
            .await;
        if let Ok((status, _h, text)) = gql
            && (200..300).contains(&status)
        {
            let body: Value = serde_json::from_str(&text).unwrap_or(Value::Null);
            if let Some(nodes) = body
                .get("data")
                .and_then(|d| d.get("productVariants"))
                .and_then(|p| p.get("nodes"))
                .and_then(Value::as_array)
            {
                for node in nodes {
                    if node.get("sku").and_then(Value::as_str) == Some(sku)
                        && let Some(gid) = node
                            .get("product")
                            .and_then(|p| p.get("id"))
                            .and_then(Value::as_str)
                    {
                        return Ok(Some(
                            gid.trim_start_matches("gid://shopify/Product/").to_string(),
                        ));
                    }
                }
                if search_safe {
                    return Ok(None);
                }
            }
        }
        let (data, _h) = self
            .rest(
                secrets,
                settings,
                reqwest::Method::GET,
                "/products.json?limit=250&fields=id,variants",
            )
            .await?;
        for p in data
            .get("products")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default()
        {
            for v in p
                .get("variants")
                .and_then(Value::as_array)
                .cloned()
                .unwrap_or_default()
            {
                if v.get("sku").and_then(Value::as_str) == Some(sku) {
                    return Ok(p.get("id").map(|id| match id {
                        Value::String(s) => s.clone(),
                        other => other.to_string(),
                    }));
                }
            }
        }
        Ok(None)
    }
    async fn ensure_webhooks(
        &self,
        secrets: &StoreSecrets,
        settings: &Value,
        req: &super::store_write::WebhookEnsure,
    ) -> SResult {
        super::store_write::shopify_ensure_webhooks(self, secrets, settings, req).await
    }
    async fn upsert_product(
        &self,
        secrets: &StoreSecrets,
        settings: &Value,
        req: &super::store_write::UpsertProduct,
    ) -> SResult {
        super::store_write::shopify_upsert_product(self, secrets, settings, req).await
    }
}
/// Node extractShopifyBuyerIp (validated, ::ffff: stripped).
pub fn extract_buyer_ip(order: &Value) -> Option<String> {
    let details = order
        .get("client_details")
        .cloned()
        .unwrap_or_else(|| json!({}));
    for cand in [
        order.get("browser_ip"),
        details.get("browser_ip"),
        order.get("buyerIp"),
    ] {
        if let Some(ip) = cand.and_then(Value::as_str) {
            let ip = ip.trim().trim_start_matches("::ffff:");
            if valid_ip(ip) {
                return Some(ip.to_string());
            }
        }
    }
    None
}
fn valid_ip(ip: &str) -> bool {
    if ip.contains(':') {
        return ip.chars().all(|c| c.is_ascii_hexdigit() || c == ':')
            && ip.split(':').all(|p| p.len() <= 4);
    }
    let parts: Vec<&str> = ip.split('.').collect();
    parts.len() == 4
        && parts
            .iter()
            .all(|p| p.parse::<u16>().is_ok_and(|n| n <= 255) && !p.is_empty())
}
/// RFC5988 Link rel="next" page_info extraction.
pub fn next_page_info(link: &str) -> Option<String> {
    for part in link.split(',') {
        if !part.contains("rel=\"next\"") {
            continue;
        }
        let start = part.find("page_info=")? + "page_info=".len();
        let rest = &part[start..];
        let end = rest.find(['&', '>']).unwrap_or(rest.len());
        return Some(rest[..end].to_string());
    }
    None
}

// ── OAuth pure legs (state, authorize URLs, install HMAC) ─────────

/// Signed state payload (Node OAuthStatePayload).
#[derive(Debug, Clone)]
pub struct OAuthState {
    /// shopify | woocommerce.
    pub provider: String,
    /// Tenant id.
    pub tenant_id: String,
    /// Shopify shop domain.
    pub shop: Option<String>,
    /// Woo store base URL.
    pub store_url: Option<String>,
    /// Display name.
    pub name: Option<String>,
    /// Random nonce hex.
    pub nonce: String,
    /// Epoch ms expiry.
    pub exp: i64,
}
/// Random 16-byte hex nonce.
pub fn new_nonce() -> String {
    use rand::RngCore as _;
    let mut buf = [0u8; 16];
    rand::rng().fill_bytes(&mut buf);
    buf.iter().map(|b| format!("{b:02x}")).collect()
}
fn hmac_hex(secret: &str, message: &str) -> String {
    let Ok(mut mac) = <Hmac<Sha256> as KeyInit>::new_from_slice(secret.as_bytes()) else {
        return String::new();
    };
    mac.update(message.as_bytes());
    mac.finalize()
        .into_bytes()
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect()
}
fn safe_equal(a: &str, b: &str) -> bool {
    use subtle::ConstantTimeEq as _;
    a.len() == b.len() && bool::from(a.as_bytes().ct_eq(b.as_bytes()))
}
/// Node signOAuthState: base64url(json).hex-hmac. JSON key order
/// provider,tenantId,shop/storeUrl,name,nonce,exp (Node insertion).
pub fn sign_oauth_state(state: &OAuthState, secret: &str) -> String {
    let mut payload = json!({"provider": state.provider, "tenantId": state.tenant_id});
    if let Some(shop) = &state.shop {
        payload["shop"] = json!(shop);
    }
    if let Some(url) = &state.store_url {
        payload["storeUrl"] = json!(url);
    }
    if let Some(name) = &state.name {
        payload["name"] = json!(name);
    }
    payload["nonce"] = json!(state.nonce);
    payload["exp"] = json!(state.exp);
    let encoded =
        base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(payload.to_string().as_bytes());
    format!("{encoded}.{}", hmac_hex(secret, &encoded))
}
/// Node verifyOAuthState: None on ANY failure.
pub fn verify_oauth_state(token: &str, secret: &str, now_ms: i64) -> Option<OAuthState> {
    if token.is_empty() || secret.is_empty() {
        return None;
    }
    let dot = token.rfind('.')?;
    if dot == 0 {
        return None;
    }
    let (encoded, sig) = (&token[..dot], &token[dot + 1..]);
    if !safe_equal(sig, &hmac_hex(secret, encoded)) {
        return None;
    }
    let raw = base64::engine::general_purpose::URL_SAFE_NO_PAD
        .decode(encoded)
        .ok()?;
    let p: Value = serde_json::from_slice(&raw).ok()?;
    let provider = p.get("provider")?.as_str()?;
    if provider != "shopify" && provider != "woocommerce" {
        return None;
    }
    let tenant_id = p.get("tenantId")?.as_str().filter(|s| !s.is_empty())?;
    let nonce = p.get("nonce")?.as_str().filter(|s| !s.is_empty())?;
    let exp = p.get("exp")?.as_i64()?;
    if exp <= now_ms {
        return None;
    }
    let shop = p.get("shop").and_then(Value::as_str).map(str::to_string);
    let store_url = p
        .get("storeUrl")
        .and_then(Value::as_str)
        .map(str::to_string);
    if provider == "shopify" && shop.as_deref().unwrap_or("").is_empty() {
        return None;
    }
    if provider == "woocommerce" && store_url.as_deref().unwrap_or("").is_empty() {
        return None;
    }
    Some(OAuthState {
        provider: provider.into(),
        tenant_id: tenant_id.into(),
        shop,
        store_url,
        name: p.get("name").and_then(Value::as_str).map(str::to_string),
        nonce: nonce.into(),
        exp,
    })
}
/// Node verifyShopifyInstallHmac over sorted query (minus hmac/signature).
pub fn verify_shopify_install_hmac(query: &HashMap<String, String>, secret: &str) -> bool {
    let Some(raw) = query.get("hmac") else {
        return false;
    };
    if secret.is_empty() {
        return false;
    }
    let mut keys: Vec<&String> = query
        .keys()
        .filter(|k| *k != "hmac" && *k != "signature")
        .collect();
    keys.sort();
    let message = keys
        .iter()
        .map(|k| format!("{k}={}", query[*k]))
        .collect::<Vec<_>>()
        .join("&");
    safe_equal(raw, &hmac_hex(secret, &message))
}
/// Node isInstallTimestampFresh (24h window, epoch seconds).
pub fn install_timestamp_fresh(timestamp: Option<&str>, now_ms: i64) -> bool {
    let Some(ts) = timestamp.and_then(|t| t.parse::<f64>().ok()) else {
        return false;
    };
    (now_ms as f64 - ts * 1000.0).abs() <= 24.0 * 60.0 * 60.0 * 1000.0
}
fn form_encode(v: &str) -> String {
    // URLSearchParams encoding: space -> +, unreserved kept.
    let mut out = String::new();
    for b in v.bytes() {
        match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'*' => {
                out.push(b as char)
            }
            b' ' => out.push('+'),
            _ => out.push_str(&format!("%{b:02X}")),
        }
    }
    out
}
/// Shopify authorize URL (Node shopifyAuthorizeUrl params order).
pub fn shopify_authorize_url(
    shop_domain: &str,
    client_id: &str,
    redirect_uri: &str,
    state: &str,
) -> String {
    format!(
        "https://{shop_domain}/admin/oauth/authorize?client_id={}&scope={}&redirect_uri={}&state={}",
        form_encode(client_id),
        form_encode(&SHOPIFY_OAUTH_SCOPES.join(",")),
        form_encode(redirect_uri),
        form_encode(state)
    )
}
/// Woo wc-auth authorize URL (Node wooCommerceAuthorizeUrl order).
pub fn woo_authorize_url(
    base: &str,
    tenant_id: &str,
    return_url: &str,
    callback_url: &str,
) -> String {
    format!(
        "{base}/wc-auth/v1/authorize?app_name=EcoMate&scope=read_write&user_id={}&return_url={}&callback_url={}",
        form_encode(tenant_id),
        form_encode(return_url),
        form_encode(callback_url)
    )
}
/// OAuth success/declined HTML (Node oauthSuccessHtml verbatim shape).
pub fn oauth_success_html(store_name: &str, shop_or_url: &str) -> String {
    let name = escape_html(store_name);
    let shop = escape_html(shop_or_url);
    let shown = if name.is_empty() { &shop } else { &name };
    format!(
        "<!DOCTYPE html><html lang=\"en\"><head><meta charset=\"utf-8\"><title>Store connected</title></head><body style=\"font-family:sans-serif;max-width:560px;margin:48px auto;padding:0 16px\"><h1>Store connected</h1><p><strong>{shown}</strong> ({shop}) is now linked to EcoMate.</p><p>Next step: open EcoMate → Sales Channels → Stores, select this store and run <strong>Test Connection</strong>, then configure sync.</p></body></html>"
    )
}
/// OAuth declined HTML (Node verbatim).
pub fn oauth_declined_html() -> String {
    "<!DOCTYPE html><html lang=\"en\"><head><meta charset=\"utf-8\"><title>Store not connected</title></head><body style=\"font-family:sans-serif;max-width:560px;margin:48px auto;padding:0 16px\"><h1>Store not connected</h1><p>The connection was not approved. You can close this tab and try again from EcoMate → Sales Channels → Connect a store.</p></body></html>".into()
}
fn escape_html(s: &str) -> String {
    s.replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace('"', "&quot;")
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used)]
mod tests {
    use super::*;
    #[test]
    fn probe_mapping_and_redaction() {
        assert_eq!(
            connection_from_probe(200, Some("x".into()), None, None)["authenticated"],
            true
        );
        assert_eq!(
            connection_from_probe(403, None, None, None)["permissionsOk"],
            false
        );
        assert_eq!(
            connection_from_probe(401, None, None, None)["reachable"],
            true
        );
        let mut sec = StoreSecrets::from_value(&json!({"consumerSecret": "sekret"}));
        sec.set("shop", "a.myshopify.com".into());
        assert!(!format!("{sec:?}").contains("sekret"));
    }
    #[test]
    fn ctx_validation_messages() {
        let woo = WooStore::new();
        let err = woo.ctx(&StoreSecrets::default(), &json!({})).unwrap_err();
        assert!(err.0.contains("[woocommerce] missing connection settings"));
        let shop = ShopifyStore::new();
        let sec = StoreSecrets::from_value(&json!({"accessToken": "x", "shop": "a.myshopify.com"}));
        assert!(
            shop.shop(&sec, &json!({}))
                .unwrap_err()
                .0
                .contains("reconnect")
        );
        let sec = StoreSecrets::from_value(
            &json!({"shop": "https://a.myshopify.com/", "oauthAccessToken": "t"}),
        );
        assert_eq!(shop.shop(&sec, &json!({})).unwrap(), "a.myshopify.com");
    }
    #[test]
    fn oauth_state_roundtrip_and_tamper() {
        let state = OAuthState {
            provider: "shopify".into(),
            tenant_id: "t1".into(),
            shop: Some("a.myshopify.com".into()),
            store_url: None,
            name: Some("A".into()),
            nonce: "abc".into(),
            exp: 2_000_000,
        };
        let token = sign_oauth_state(&state, "secret");
        let back = verify_oauth_state(&token, "secret", 1_000_000).unwrap();
        assert_eq!(back.shop.as_deref(), Some("a.myshopify.com"));
        assert!(verify_oauth_state(&token, "wrong", 1_000_000).is_none());
        assert!(verify_oauth_state(&token, "secret", 3_000_000).is_none());
        let url = shopify_authorize_url("a.myshopify.com", "cid", "https://x/cb", &token);
        assert!(url.starts_with(
            "https://a.myshopify.com/admin/oauth/authorize?client_id=cid&scope=read_products%2C"
        ));
        let woo = woo_authorize_url(
            "https://shop.example",
            "t1",
            "https://x/r?state=s",
            "https://x/c?state=s",
        );
        assert!(woo.contains("/wc-auth/v1/authorize?app_name=EcoMate&scope=read_write"));
    }
    #[test]
    fn install_hmac_and_helpers() {
        let mut q: HashMap<String, String> = [
            ("code".into(), "c1".into()),
            ("shop".into(), "a.myshopify.com".into()),
            ("timestamp".into(), "1000".into()),
        ]
        .into_iter()
        .collect();
        let sig = hmac_hex("sekret", "code=c1&shop=a.myshopify.com&timestamp=1000");
        q.insert("hmac".into(), sig);
        assert!(verify_shopify_install_hmac(&q, "sekret"));
        assert!(!verify_shopify_install_hmac(&q, "other"));
        assert!(install_timestamp_fresh(Some("1000"), 1_000_000));
        assert!(!install_timestamp_fresh(None, 1_000_000));
        assert_eq!(
            next_page_info("<https://x/orders.json?page_info=abc&limit=2>; rel=\"next\"").unwrap(),
            "abc"
        );
        assert_eq!(
            extract_buyer_ip(&json!({"browser_ip": "::ffff:1.2.3.4"})).unwrap(),
            "1.2.3.4"
        );
        assert!(extract_buyer_ip(&json!({"browser_ip": "999.1.1.1"})).is_none());
    }
}
