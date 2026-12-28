//! Slice A port: Shopify app auth + encrypted shop registry + settings +
//! BD phone + EcoMate bridge signing.
//!
//! Source of truth (Node): `apps/shopify-app/app/lib/{shopify,session,
//! registry,bridge,settings,phone}.mjs` (+ `thankyou.mjs`'s
//! `normalizeThankYouConfig`, which `settings.mjs` depends on).
//!
//! Boss decision (2026-12-28): prebuilt mature crate over hand-rolling.
//! Shopify protocol work delegates to `shopify_api = "1"` with features
//! `oauth` + `webhooks`:
//!   - session-token verify   -> `oauth::ShopifyApp::verify_session_token`
//!   - webhook HMAC verify    -> `webhooks::Webhook::verify`
//!   - OAuth install link     -> `ShopifyApp::authorization_url`
//!     (+ `oauth::AuthorizationRequest`)
//!   - OAuth callback HMAC    -> `ShopifyApp::verify_query`
//!   - code exchange          -> `ShopifyApp::exchange_code` (async)
//!   - expiring offline token -> `ShopifyApp::exchange_session_token(..,
//!     RequestedToken::ExpiringOffline)`; renewal is the client's job via
//!     `Auth::expiring_token(..)` + a `TokenStore` (registry-backed, below)
//!   - app-proxy verify       -> `ShopifyApp::verify_app_proxy`
//!   - runtime GraphQL        -> `Shopify::graphql(query, variables)`
//! Hand-rolled here only where the crate has no equivalent: operator
//! admin HMAC, AES-256-GCM registry file (Node-compatible format),
//! settings/tracking gate, BD phone, EcoMate bridge signing.
//!
//! INTEGRATION POINTS (verify at compile time; signatures taken from the
//! crate README/docs.rs oauth+webhooks pages, not yet compiled here):
//!   1. `SessionToken::shop()` / `user_id()` accessor shapes.
//!   2. `Webhook::verify` header-pairs argument shape.
//!   3. `Shopify::graphql` variables argument type (assumed `Value`).
//!   4. Whether `AuthorizationRequest` has an expiring-token option for
//!      the code exchange; if not, use `token_exchange_form` (expiring=1)
//!      or exchange via session token after install.
//!   5. `TokenStore` trait shape for `RegistryTokenStore` (skeleton only;
//!      token <-> registry `Value` conversion is provided).
//!
//! Deps: serde, serde_json, hmac, sha2, base64, subtle, aes-gcm, rand,
//! shopify_api (oauth, webhooks). No reqwest: network calls are the
//! crate's (async) or returned as [`RequestSpec`]s for the caller.

use std::collections::BTreeMap;
use std::fmt;
use std::fs;
use std::io::Write as _;
use std::path::{Path, PathBuf};

use base64::Engine as _;
use hmac::{Hmac, KeyInit as _, Mac as _};
use serde_json::{Map, Value, json};
use sha2::Sha256;
use subtle::ConstantTimeEq as _;

pub use shopify_api::oauth::{
    AuthorizationRequest, RequestedToken, SessionToken, ShopifyApp, SignedQuery,
};
pub use shopify_api::webhooks::Webhook;
pub use shopify_api::{ShopDomain, Shopify, TokenData};

// ---------------------------------------------------------------- errors

/// Mirror of `session.mjs` `AuthError` (message + HTTP status + code).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AuthError {
    pub message: String,
    pub status: u16,
    pub code: String,
}

impl AuthError {
    pub fn new(message: impl Into<String>) -> Self {
        Self {
            message: message.into(),
            status: 401,
            code: "unauthorized".to_string(),
        }
    }
    pub fn with(message: impl Into<String>, status: u16, code: impl Into<String>) -> Self {
        Self {
            message: message.into(),
            status,
            code: code.into(),
        }
    }
    fn not_configured() -> Self {
        Self::with("app credentials not configured", 500, "auth_not_configured")
    }
}

impl fmt::Display for AuthError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "{}", self.message)
    }
}
impl std::error::Error for AuthError {}

/// Mirror of `settings.mjs` `SettingsError`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SettingsError {
    pub message: String,
    pub code: String,
    pub status: u16,
}

impl SettingsError {
    pub fn new(message: impl Into<String>) -> Self {
        Self {
            message: message.into(),
            code: "invalid_settings".to_string(),
            status: 400,
        }
    }
    pub fn with(message: impl Into<String>, code: impl Into<String>, status: u16) -> Self {
        Self {
            message: message.into(),
            code: code.into(),
            status,
        }
    }
}

impl fmt::Display for SettingsError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "{}", self.message)
    }
}
impl std::error::Error for SettingsError {}

/// Registry failures: always fail closed, never wipe (Node parity).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RegistryError(pub String);

impl fmt::Display for RegistryError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "{}", self.0)
    }
}
impl std::error::Error for RegistryError {}

fn reg_err(message: impl Into<String>) -> RegistryError {
    RegistryError(message.into())
}

/// A pure HTTP request description; the caller performs it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RequestSpec {
    pub method: &'static str,
    pub url: String,
    pub headers: Vec<(String, String)>,
    pub body: Option<String>,
}

// ---------------------------------------------------------------- helpers

pub fn hex_encode(bytes: &[u8]) -> String {
    let mut out = String::with_capacity(bytes.len() * 2);
    for b in bytes {
        out.push(char::from_digit(u32::from(b >> 4), 16).unwrap_or('0'));
        out.push(char::from_digit(u32::from(b & 0x0f), 16).unwrap_or('0'));
    }
    out
}

pub fn hex_decode(s: &str) -> Option<Vec<u8>> {
    let bytes = s.as_bytes();
    if bytes.len() % 2 != 0 {
        return None;
    }
    let mut out = Vec::with_capacity(bytes.len() / 2);
    let mut i = 0;
    while i < bytes.len() {
        let hi = char::from(*bytes.get(i)?).to_digit(16)?;
        let lo = char::from(*bytes.get(i + 1)?).to_digit(16)?;
        out.push(u8::try_from(hi * 16 + lo).ok()?);
        i += 2;
    }
    Some(out)
}

/// HMAC-SHA256 over concatenated parts (Node: chained `.update()` calls).
pub fn hmac_sha256(key: &[u8], parts: &[&[u8]]) -> [u8; 32] {
    // HMAC accepts keys of any length; new_from_slice cannot fail here.
    let mut mac = match Hmac::<Sha256>::new_from_slice(key) {
        Ok(mac) => mac,
        Err(_) => return [0u8; 32],
    };
    for part in parts {
        mac.update(part);
    }
    let tag = mac.finalize().into_bytes();
    let mut out = [0u8; 32];
    out.copy_from_slice(&tag);
    out
}

pub fn hmac_hex(secret: &str, message: &str) -> String {
    hex_encode(&hmac_sha256(secret.as_bytes(), &[message.as_bytes()]))
}

/// Constant-time equality (length mismatch is public, as in Node).
pub fn ct_eq(a: &[u8], b: &[u8]) -> bool {
    a.len() == b.len() && bool::from(a.ct_eq(b))
}

/// `application/x-www-form-urlencoded` encoding, matching JS
/// `URLSearchParams` serialisation (space -> `+`).
pub fn form_encode(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    for &b in s.as_bytes() {
        match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'*' | b'-' | b'.' | b'_' => {
                out.push(char::from(b));
            }
            b' ' => out.push('+'),
            _ => {
                out.push('%');
                out.push(
                    char::from_digit(u32::from(b >> 4), 16)
                        .unwrap_or('0')
                        .to_ascii_uppercase(),
                );
                out.push(
                    char::from_digit(u32::from(b & 0x0f), 16)
                        .unwrap_or('0')
                        .to_ascii_uppercase(),
                );
            }
        }
    }
    out
}

pub fn form_query(pairs: &[(String, String)]) -> String {
    pairs
        .iter()
        .map(|(k, v)| format!("{}={}", form_encode(k), form_encode(v)))
        .collect::<Vec<_>>()
        .join("&")
}

pub fn random_bytes<const N: usize>() -> [u8; N] {
    let mut buf = [0u8; N];
    rand::RngCore::fill_bytes(&mut rand::rng(), &mut buf);
    buf
}

pub fn now_unix_sec() -> i64 {
    match std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH) {
        Ok(d) => i64::try_from(d.as_secs()).unwrap_or(i64::MAX),
        Err(_) => 0,
    }
}

/// ISO-8601 UTC (`2026-12-28T05:00:00.000Z`, JS `Date#toISOString` shape)
/// for a unix timestamp in seconds. Pure civil-date conversion, no chrono.
pub fn iso8601_utc(unix_sec: i64) -> String {
    let days = unix_sec.div_euclid(86_400);
    let secs = unix_sec.rem_euclid(86_400);
    // Howard Hinnant's civil-from-days algorithm.
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z.rem_euclid(146_097);
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let y = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = if m <= 2 { y + 1 } else { y };
    format!(
        "{year:04}-{m:02}-{d:02}T{:02}:{:02}:{:02}.000Z",
        secs / 3600,
        (secs % 3600) / 60,
        secs % 60
    )
}

pub fn now_iso8601() -> String {
    iso8601_utc(now_unix_sec())
}

// ------------------------------------------------------- shopify constants

pub const API_VERSION: &str = "2025-10";

/// Must stay in sync with `shopify.app.toml` `[access_scopes]` (tested).
/// Least-privilege set; deliberately NOT `write_orders` / `read_customers`.
pub const SCOPES: [&str; 8] = [
    "read_orders",
    "read_draft_orders",
    "write_draft_orders",
    "read_products",
    "read_checkouts",
    "write_pixels",
    "read_customer_events",
    "read_script_tags",
];

/// `^[a-z0-9][a-z0-9-]*\.myshopify\.com$` case-insensitive (Node parity;
/// the crate's `ShopDomain` also accepts a bare shop name, so the strict
/// full-domain check stays here for request-supplied values).
pub fn is_valid_shop_domain(shop: &str) -> bool {
    let lower = shop.to_ascii_lowercase();
    let Some(label) = lower.strip_suffix(".myshopify.com") else {
        return false;
    };
    let mut chars = label.chars();
    match chars.next() {
        Some(c) if c.is_ascii_alphanumeric() => {}
        _ => return false,
    }
    chars.all(|c| c.is_ascii_alphanumeric() || c == '-')
}

// ------------------------------------------------- shopify_api delegation

/// Thin wrapper over `shopify_api::oauth::ShopifyApp` keeping the Node
/// module's call shapes (shop domain string in, plain values out).
pub struct ShopifyAppAuth {
    app: ShopifyApp,
    api_key: String,
    api_secret: String,
}

impl ShopifyAppAuth {
    pub fn new(api_key: &str, api_secret: &str) -> Self {
        Self {
            app: ShopifyApp::new(api_key, api_secret),
            api_key: api_key.to_string(),
            api_secret: api_secret.to_string(),
        }
    }

    pub fn app(&self) -> &ShopifyApp {
        &self.app
    }

    fn require_credentials(&self) -> Result<(), AuthError> {
        if self.api_key.is_empty() || self.api_secret.is_empty() {
            return Err(AuthError::not_configured());
        }
        Ok(())
    }

    /// Install link (Node `installUrl`). Generates `state` when not given.
    /// Returns `(url, state)`; caller stores state (cookie) and compares
    /// it on the callback, exactly as the Node server does.
    pub fn install_url(
        &self,
        shop: &str,
        redirect_uri: &str,
        scopes: &[&str],
        state: Option<&str>,
    ) -> Result<(String, String), AuthError> {
        if !is_valid_shop_domain(shop) {
            return Err(AuthError::with("Invalid shop domain", 400, "invalid_shop"));
        }
        let state = state.map_or_else(|| hex_encode(&random_bytes::<16>()), str::to_string);
        let domain = ShopDomain::new(shop)
            .map_err(|e| AuthError::with(e.to_string(), 400, "invalid_shop"))?;
        let request =
            AuthorizationRequest::new(redirect_uri, &state).scopes(scopes.iter().copied());
        Ok((self.app.authorization_url(&domain, &request), state))
    }

    /// OAuth callback / admin-launch query HMAC (Node `verifyOAuthHmac`).
    /// `raw_query` is the raw query string, with or without `?`. The crate
    /// also enforces the `timestamp` freshness window (90 s) that Node
    /// did not — stricter, intended. Read params via `SignedQuery::get`.
    pub fn verify_oauth_query(&self, raw_query: &str) -> Result<SignedQuery, AuthError> {
        self.require_credentials()?;
        self.app
            .verify_query(raw_query)
            .map_err(|e| AuthError::new(format!("bad oauth hmac: {e}")))
    }

    /// App-proxy request signature (no Node equivalent; new capability).
    pub fn verify_app_proxy(&self, raw_query: &str) -> Result<SignedQuery, AuthError> {
        self.require_credentials()?;
        self.app
            .verify_app_proxy(raw_query)
            .map_err(|e| AuthError::new(format!("bad app proxy signature: {e}")))
    }

    /// Embedded-app session token (Node `verifySessionToken`): HS256,
    /// aud == client id, exp/nbf, iss/dest pinned to the shop — all
    /// verified inside the crate.
    pub fn verify_session_token(&self, token: &str) -> Result<SessionToken, AuthError> {
        self.require_credentials()?;
        self.app
            .verify_session_token(token)
            .map_err(|e| AuthError::new(format!("bad session token: {e}")))
    }

    /// Exchange a verified callback's `code` for an access token
    /// (Node `exchangeCodeForToken`). INTEGRATION POINT: if
    /// `AuthorizationRequest` cannot request an expiring token, follow
    /// with a session-token exchange or `token_exchange_form(.., true)`.
    pub async fn exchange_code(
        &self,
        callback: &SignedQuery,
    ) -> Result<TokenData, shopify_api::Error> {
        self.app.exchange_code(callback).await
    }

    /// Session-token exchange for an expiring offline token (refresh
    /// token included; the built client renews it via `TokenStore`).
    pub async fn exchange_session_token_expiring(
        &self,
        session: &SessionToken,
    ) -> Result<TokenData, shopify_api::Error> {
        self.app
            .exchange_session_token(session, RequestedToken::ExpiringOffline)
            .await
    }

    /// Admin API client for a shop with a stored/obtained token.
    pub fn client(
        &self,
        shop: &ShopDomain,
        token: TokenData,
    ) -> Result<Shopify, shopify_api::Error> {
        self.app.client(shop, token)
    }
}

/// Webhook HMAC verify (Node `verifyWebhookHmac`), delegated: the crate
/// verifies the base64 HMAC over the raw body and parses topic/shop.
/// Stricter than Node: only JSON bodies (first byte `{`) verify.
/// INTEGRATION POINT: header-pairs argument shape.
pub fn verify_webhook(
    headers: &[(String, String)],
    raw_body: &[u8],
    secret: &str,
) -> Result<Webhook, AuthError> {
    if secret.is_empty() {
        return Err(AuthError::not_configured());
    }
    Webhook::verify(
        headers.iter().map(|(k, v)| (k.as_str(), v.as_str())),
        raw_body,
        secret,
    )
    .map_err(|e| AuthError::new(format!("bad webhook hmac: {e}")))
}

/// Runtime (untyped) Admin GraphQL (Node `adminGraphql`): returns `data`
/// as `Value`; GraphQL `errors` surface as the crate's error type.
/// INTEGRATION POINT: variables argument type (assumed `Value`).
pub async fn admin_graphql(
    client: &Shopify,
    query: &str,
    variables: Value,
) -> Result<Value, shopify_api::Error> {
    client.graphql(query, variables).await
}

/// Token <-> registry JSON. `TokenData` serializes (crate README), so the
/// registry entry can hold it verbatim under e.g. `token`.
pub fn token_data_to_value(token: &TokenData) -> Value {
    serde_json::to_value(token).unwrap_or(Value::Null)
}

pub fn token_data_from_value(value: &Value) -> Option<TokenData> {
    serde_json::from_value(value.clone()).ok()
}

// --------------------------------------- token endpoint request specs
// Pure builders for the OAuth token endpoint, kept for the expiring=1 /
// refresh flows and as a transport-agnostic fallback. Preferred path is
// the crate exchange above; these return `(url, form pairs)` and never
// perform I/O.

pub fn token_exchange_form(
    shop: &str,
    api_key: &str,
    api_secret: &str,
    code: &str,
    expiring: bool,
) -> (String, Vec<(String, String)>) {
    let mut form = vec![
        ("client_id".to_string(), api_key.to_string()),
        ("client_secret".to_string(), api_secret.to_string()),
        ("code".to_string(), code.to_string()),
    ];
    if expiring {
        form.push(("expiring".to_string(), "1".to_string()));
    }
    (format!("https://{shop}/admin/oauth/access_token"), form)
}

pub fn token_refresh_form(
    shop: &str,
    api_key: &str,
    api_secret: &str,
    refresh_token: &str,
) -> (String, Vec<(String, String)>) {
    (
        format!("https://{shop}/admin/oauth/access_token"),
        vec![
            ("client_id".to_string(), api_key.to_string()),
            ("client_secret".to_string(), api_secret.to_string()),
            ("grant_type".to_string(), "refresh_token".to_string()),
            ("refresh_token".to_string(), refresh_token.to_string()),
        ],
    )
}

/// Parsed token-endpoint response (offline / expiring offline).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct OAuthToken {
    pub access_token: String,
    pub scope: Option<String>,
    pub expires_at: Option<i64>,
    pub refresh_token: Option<String>,
    pub refresh_token_expires_at: Option<i64>,
}

pub fn parse_token_response(body: &Value, now_sec: i64) -> Option<OAuthToken> {
    let access_token = body.get("access_token")?.as_str()?.to_string();
    let at = |key: &str| body.get(key).and_then(Value::as_i64).map(|s| now_sec + s);
    Some(OAuthToken {
        access_token,
        scope: body
            .get("scope")
            .and_then(Value::as_str)
            .map(str::to_string),
        expires_at: at("expires_in"),
        refresh_token: body
            .get("refresh_token")
            .and_then(Value::as_str)
            .map(str::to_string),
        refresh_token_expires_at: at("refresh_token_expires_in"),
    })
}

// ------------------------------------------- GraphQL operation specs
// Query/mutation text + variables for the Node sync helpers; execute via
// `admin_graphql` (runtime) or the crate's checked `graphql!` at the
// call site. Response shaping stays pure and testable.

pub const WEB_PIXEL_QUERY: &str =
    "query { webPixels(first: 20) { nodes { id settings app { id title } } } }";

pub const WEB_PIXEL_UPDATE_MUTATION: &str = "mutation($id: ID!, $settings: JSON!) { webPixelUpdate(id: $id, webPixel: { settings: $settings }) { webPixel { id } userErrors { message } } }";

pub const WEB_PIXEL_CREATE_MUTATION: &str = "mutation($settings: JSON!) { webPixelCreate(webPixel: { settings: $settings }) { webPixel { id } userErrors { message } } }";

/// Node `syncWebPixel` step 2: given the query `data`, pick update vs
/// create. Returns `(mutation, variables, all_pixels)`.
pub fn web_pixel_sync_mutation(data: &Value, settings_json: &Value) -> (String, Value, Value) {
    let pixels = data
        .get("webPixels")
        .and_then(|w| w.get("nodes"))
        .cloned()
        .unwrap_or_else(|| json!([]));
    let own_id = pixels
        .as_array()
        .and_then(|a| a.first())
        .and_then(|p| p.get("id"))
        .and_then(Value::as_str);
    match own_id {
        Some(id) => (
            WEB_PIXEL_UPDATE_MUTATION.to_string(),
            json!({ "id": id, "settings": settings_json }),
            pixels,
        ),
        None => (
            WEB_PIXEL_CREATE_MUTATION.to_string(),
            json!({ "settings": settings_json }),
            pixels,
        ),
    }
}

/// Extract `userErrors` messages from a mutation payload field, if any.
pub fn user_errors(data: &Value, field: &str) -> Vec<String> {
    data.get(field)
        .and_then(|f| f.get("userErrors"))
        .and_then(Value::as_array)
        .map(|errs| {
            errs.iter()
                .filter_map(|e| e.get("message").and_then(Value::as_str).map(str::to_string))
                .collect()
        })
        .unwrap_or_default()
}

pub const SHOP_ID_QUERY: &str = "query { shop { id } }";

pub const METAFIELDS_SET_MUTATION: &str = "mutation($metafields: [MetafieldsSetInput!]!) {\n    metafieldsSet(metafields: $metafields) { metafields { id } userErrors { message } } }";

/// Node `syncShopMetafield` variables (`ecomate.guards` /
/// `ecomate.thank_you` are `key` = "guards" / "thank_you").
pub fn shop_metafield_variables(
    shop_id: &str,
    namespace: &str,
    key: &str,
    config: &Value,
) -> Value {
    json!({
        "metafields": [{
            "ownerId": shop_id,
            "namespace": namespace,
            "key": key,
            "type": "json",
            "value": config.to_string(),
        }]
    })
}

pub const RECENT_ORDERS_QUERY: &str = "query($q: String!) {\n    orders(first: 100, query: $q, sortKey: CREATED_AT, reverse: true) {\n      nodes { createdAt phone customer { phone } shippingAddress { phone } }\n    } }";

pub fn recent_orders_variables(since_iso: &str) -> Value {
    json!({ "q": format!("created_at:>={since_iso}") })
}

// ---------------------------------------------- operator admin HMAC auth
// No crate equivalent (EcoMate-internal): ported from `session.mjs`.
// NO unauthenticated admin endpoints: session token OR operator HMAC
// (`x-ecomate-admin-timestamp` + `x-ecomate-admin-hmac` = hex
// HMAC-SHA256(secret, `v1.{method}.{path}.{shop}.{ts}.` + rawBody),
// 5-minute window). The authenticated shop wins; claimed-shop mismatch
// is 403 — a token for shop A can never act on shop B.

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AdminIdentity {
    pub shop: String,
    pub sub: Option<Value>,
    pub sid: Option<Value>,
    pub via: &'static str, // "session_token" | "admin_hmac"
}

pub fn sign_admin_request(
    secret: &str,
    method: &str,
    path: &str,
    shop: &str,
    timestamp: i64,
    raw_body: &[u8],
) -> String {
    let prefix = format!(
        "v1.{}.{path}.{shop}.{timestamp}.",
        method.to_ascii_uppercase()
    );
    hex_encode(&hmac_sha256(
        secret.as_bytes(),
        &[prefix.as_bytes(), raw_body],
    ))
}

fn header<'a>(headers: &'a [(String, String)], name: &str) -> Option<&'a str> {
    headers
        .iter()
        .find(|(k, _)| k.eq_ignore_ascii_case(name))
        .map(|(_, v)| v.as_str())
}

pub fn verify_admin_hmac(
    headers: &[(String, String)],
    method: &str,
    path: &str,
    shop: &str,
    raw_body: &[u8],
    api_secret: &str,
    now_sec: i64,
    window_sec: i64,
) -> Result<AdminIdentity, AuthError> {
    if api_secret.is_empty() {
        return Err(AuthError::not_configured());
    }
    let ts: i64 = header(headers, "x-ecomate-admin-timestamp")
        .and_then(|v| v.trim().parse().ok())
        .ok_or_else(|| AuthError::new("admin HMAC timestamp outside window"))?;
    if (now_sec - ts).abs() > window_sec {
        return Err(AuthError::new("admin HMAC timestamp outside window"));
    }
    if !is_valid_shop_domain(shop) {
        return Err(AuthError::new("admin HMAC requires a valid shop"));
    }
    let given = header(headers, "x-ecomate-admin-hmac").unwrap_or("");
    let expected = sign_admin_request(api_secret, method, path, shop, ts, raw_body);
    if !ct_eq(expected.as_bytes(), given.as_bytes()) {
        return Err(AuthError::new("bad admin HMAC"));
    }
    Ok(AdminIdentity {
        shop: shop.to_string(),
        sub: None,
        sid: None,
        via: "admin_hmac",
    })
}

/// Authorise one admin request (Node `authorizeAdmin`).
/// INTEGRATION POINT: `SessionToken::shop()` / `user_id()` shapes;
/// `sid` has no known crate accessor and is reported as `None`.
pub fn authorize_admin(
    auth: &ShopifyAppAuth,
    headers: &[(String, String)],
    method: &str,
    path: &str,
    raw_body: &[u8],
    claimed_shop: Option<&str>,
    now_sec: i64,
) -> Result<AdminIdentity, AuthError> {
    let authorization = header(headers, "authorization").unwrap_or("");
    let identity = if let Some(token) = bearer_token(authorization) {
        let session = auth.verify_session_token(token)?;
        AdminIdentity {
            shop: session.shop().to_string(),
            sub: session.user_id().map(|u| Value::String(u.to_string())),
            sid: None,
            via: "session_token",
        }
    } else if header(headers, "x-ecomate-admin-hmac").is_some_and(|v| !v.is_empty()) {
        verify_admin_hmac(
            headers,
            method,
            path,
            claimed_shop.unwrap_or(""),
            raw_body,
            &auth.api_secret,
            now_sec,
            300,
        )?
    } else {
        return Err(AuthError::new(
            "admin endpoints require a Shopify session token or operator HMAC",
        ));
    };
    if let Some(claimed) = claimed_shop {
        if !claimed.is_empty() && claimed != identity.shop {
            return Err(AuthError::with(
                "authenticated shop does not match requested shop",
                403,
                "shop_mismatch",
            ));
        }
    }
    Ok(identity)
}

fn bearer_token(authorization: &str) -> Option<&str> {
    let (scheme, rest) = authorization.split_once(char::is_whitespace)?;
    if scheme.eq_ignore_ascii_case("bearer") {
        Some(rest.trim())
    } else {
        None
    }
}

// ------------------------------------------------------- encrypted registry
// Node-compatible file format (`registry.mjs`), byte for byte:
//   envelope JSON: {"v":1,"alg":"aes-256-gcm","iv":b64(12B),
//                   "tag":b64(16B),"ciphertext":b64}
//   plaintext JSON: {"shops":{shop: entry, ...}}  (configCache stripped)
//   AES-256-GCM, AAD = "ecomate-shop-registry-v1"
// Writes atomic: tmp file 0600 + fsync + rename; parent dir 0700.
// Wrong key / corrupt file THROWS — never silently wipes credentials.

const REGISTRY_AAD: &[u8] = b"ecomate-shop-registry-v1";

/// Parse `SHOP_REGISTRY_KEY`: 32 bytes as hex / base64 / base64url.
pub fn parse_registry_key(raw: &str) -> Result<[u8; 32], RegistryError> {
    let s = raw.trim();
    if s.is_empty() {
        return Err(reg_err(
            "SHOP_REGISTRY_KEY is required (32-byte key, base64 or hex) — refusing to store shop credentials unencrypted",
        ));
    }
    let decoded = if s.len() == 64 && s.chars().all(|c| c.is_ascii_hexdigit()) {
        hex_decode(s)
    } else {
        // Node's Buffer base64/base64url decoding is lenient about
        // alphabet and padding; try the strict engines in Node's order.
        let engines = [
            base64::engine::general_purpose::URL_SAFE,
            base64::engine::general_purpose::URL_SAFE_NO_PAD,
            base64::engine::general_purpose::STANDARD,
            base64::engine::general_purpose::STANDARD_NO_PAD,
        ];
        engines
            .iter()
            .find_map(|e| e.decode(s).ok().filter(|k| k.len() == 32))
    };
    match decoded {
        Some(key) if key.len() == 32 => {
            let mut out = [0u8; 32];
            out.copy_from_slice(&key);
            Ok(out)
        }
        _ => Err(reg_err(
            "SHOP_REGISTRY_KEY must decode to exactly 32 bytes (base64/base64url/hex) for AES-256-GCM",
        )),
    }
}

pub fn generate_registry_key() -> String {
    base64::engine::general_purpose::STANDARD.encode(random_bytes::<32>())
}

/// Strip transient fields that must never be persisted (`configCache`).
fn persistable(entry: &Value) -> Value {
    match entry {
        Value::Object(map) => {
            let mut out = map.clone();
            out.remove("configCache");
            Value::Object(out)
        }
        _ => json!({}),
    }
}

pub struct ShopRegistry {
    file: PathBuf,
    key: [u8; 32],
    shops: BTreeMap<String, Value>,
}

impl ShopRegistry {
    /// Loads + decrypts the file if present; creates it (empty) if absent
    /// so an unwritable path fails at boot, not at first install.
    pub fn open(file: impl AsRef<Path>, key: &[u8]) -> Result<Self, RegistryError> {
        let file = file.as_ref().to_path_buf();
        if file.as_os_str().is_empty() {
            return Err(reg_err("ShopRegistry: file path required"));
        }
        if key.len() != 32 {
            return Err(reg_err("ShopRegistry: key must be 32 bytes"));
        }
        let mut key32 = [0u8; 32];
        key32.copy_from_slice(key);
        let mut registry = Self {
            file,
            key: key32,
            shops: BTreeMap::new(),
        };
        if registry.file.exists() {
            registry.load()?;
        } else {
            registry.persist()?;
        }
        Ok(registry)
    }

    pub fn open_with_key_str(file: impl AsRef<Path>, key: &str) -> Result<Self, RegistryError> {
        Self::open(file, &parse_registry_key(key)?)
    }

    fn cipher(&self) -> Result<aes_gcm::Aes256Gcm, RegistryError> {
        use aes_gcm::KeyInit as _;
        aes_gcm::Aes256Gcm::new_from_slice(&self.key)
            .map_err(|_| reg_err("ShopRegistry: key must be 32 bytes"))
    }

    fn load(&mut self) -> Result<(), RegistryError> {
        use aes_gcm::aead::{Aead as _, Payload};
        let text = fs::read_to_string(&self.file).map_err(|e| {
            reg_err(format!(
                "Shop registry at {} is unreadable/corrupt ({e}); refusing to start empty and lose merchant credentials",
                self.file.display()
            ))
        })?;
        let envelope: Value = serde_json::from_str(&text).map_err(|e| {
            reg_err(format!(
                "Shop registry at {} is unreadable/corrupt ({e}); refusing to start empty and lose merchant credentials",
                self.file.display()
            ))
        })?;
        if envelope.get("v").and_then(Value::as_i64) != Some(1)
            || envelope.get("alg").and_then(Value::as_str) != Some("aes-256-gcm")
        {
            return Err(reg_err(format!(
                "Shop registry at {} has unknown format; refusing to overwrite it",
                self.file.display()
            )));
        }
        let b64 = base64::engine::general_purpose::STANDARD;
        let field =
            |name: &str| -> Option<Vec<u8>> { b64.decode(envelope.get(name)?.as_str()?).ok() };
        let plain = (|| -> Option<Vec<u8>> {
            let iv = field("iv")?;
            let tag = field("tag")?;
            let mut sealed = field("ciphertext")?;
            sealed.extend_from_slice(&tag); // aes-gcm expects ct || tag
            let nonce: aes_gcm::aead::Nonce<aes_gcm::Aes256Gcm> =
                <[u8; 12]>::try_from(iv.as_slice()).ok()?.into();
            self.cipher()
                .ok()?
                .decrypt(&nonce, Payload { msg: &sealed, aad: REGISTRY_AAD })
                .ok()
        })()
        .ok_or_else(|| {
            reg_err("Shop registry decryption failed (wrong SHOP_REGISTRY_KEY or tampered file); refusing to start empty")
        })?;
        let data: Value = serde_json::from_slice(&plain).map_err(|e| {
            reg_err(format!(
                "Shop registry at {} is unreadable/corrupt ({e}); refusing to start empty and lose merchant credentials",
                self.file.display()
            ))
        })?;
        if let Some(shops) = data.get("shops").and_then(Value::as_object) {
            for (shop, entry) in shops {
                self.shops.insert(shop.clone(), persistable(entry));
            }
        }
        Ok(())
    }

    fn persist(&self) -> Result<(), RegistryError> {
        use aes_gcm::aead::{Aead as _, Payload};
        let iv = random_bytes::<12>();
        let nonce: aes_gcm::aead::Nonce<aes_gcm::Aes256Gcm> = iv.into();
        let shops: Map<String, Value> = self
            .shops
            .iter()
            .map(|(k, v)| (k.clone(), persistable(v)))
            .collect();
        let plain = json!({ "shops": shops }).to_string();
        let sealed = self
            .cipher()?
            .encrypt(
                &nonce,
                Payload {
                    msg: plain.as_bytes(),
                    aad: REGISTRY_AAD,
                },
            )
            .map_err(|_| reg_err("Shop registry encryption failed"))?;
        let (ciphertext, tag) = sealed.split_at(sealed.len().saturating_sub(16));
        let b64 = base64::engine::general_purpose::STANDARD;
        let envelope = json!({
            "v": 1,
            "alg": "aes-256-gcm",
            "iv": b64.encode(iv),
            "tag": b64.encode(tag),
            "ciphertext": b64.encode(ciphertext),
        })
        .to_string();

        if let Some(parent) = self.file.parent() {
            if !parent.as_os_str().is_empty() {
                fs::create_dir_all(parent)
                    .map_err(|e| reg_err(format!("Shop registry mkdir failed: {e}")))?;
                set_mode(parent, 0o700);
            }
        }
        let tmp = PathBuf::from(format!(
            "{}.tmp-{}-{}",
            self.file.display(),
            std::process::id(),
            hex_encode(&random_bytes::<4>())
        ));
        let write_tmp = (|| -> std::io::Result<()> {
            let mut opts = fs::OpenOptions::new();
            opts.write(true).create_new(true);
            #[cfg(unix)]
            {
                use std::os::unix::fs::OpenOptionsExt as _;
                opts.mode(0o600);
            }
            let mut f = opts.open(&tmp)?;
            f.write_all(envelope.as_bytes())?;
            f.sync_all()?;
            Ok(())
        })();
        if let Err(e) = write_tmp {
            let _ = fs::remove_file(&tmp);
            return Err(reg_err(format!("Shop registry write failed: {e}")));
        }
        fs::rename(&tmp, &self.file)
            .map_err(|e| reg_err(format!("Shop registry rename failed: {e}")))?;
        set_mode(&self.file, 0o600);
        Ok(())
    }

    pub fn size(&self) -> usize {
        self.shops.len()
    }

    pub fn has(&self, shop: &str) -> bool {
        self.shops.contains_key(shop)
    }

    /// Deep clone — callers can never mutate stored state without set/update.
    pub fn get(&self, shop: &str) -> Option<Value> {
        self.shops.get(shop).cloned()
    }

    pub fn list(&self) -> Vec<String> {
        self.shops.keys().cloned().collect()
    }

    /// `now_iso` is injected for testability (Node: `new Date().toISOString()`).
    pub fn set(
        &mut self,
        shop: &str,
        entry: &Value,
        now_iso: &str,
    ) -> Result<Value, RegistryError> {
        if shop.is_empty() {
            return Err(reg_err("ShopRegistry.set: shop required"));
        }
        let prev = self.shops.get(shop).cloned();
        let mut next = match persistable(entry) {
            Value::Object(map) => map,
            _ => Map::new(),
        };
        let installed_at = next
            .get("installedAt")
            .filter(|v| !v.is_null())
            .cloned()
            .or_else(|| {
                prev.as_ref()
                    .and_then(|p| p.get("installedAt"))
                    .filter(|v| !v.is_null())
                    .cloned()
            })
            .unwrap_or_else(|| Value::String(now_iso.to_string()));
        next.insert("shop".to_string(), Value::String(shop.to_string()));
        next.insert("installedAt".to_string(), installed_at);
        next.insert("updatedAt".to_string(), Value::String(now_iso.to_string()));
        let next = Value::Object(next);
        self.shops.insert(shop.to_string(), next.clone());
        self.persist()?;
        Ok(next)
    }

    /// Merge-patch an existing (or new) entry and persist atomically.
    pub fn update(
        &mut self,
        shop: &str,
        patch: &Value,
        now_iso: &str,
    ) -> Result<Value, RegistryError> {
        let mut merged = match self.shops.get(shop) {
            Some(Value::Object(map)) => map.clone(),
            _ => Map::new(),
        };
        if let Value::Object(patch_map) = patch {
            for (k, v) in patch_map {
                merged.insert(k.clone(), v.clone());
            }
        }
        merged.insert("shop".to_string(), Value::String(shop.to_string()));
        self.set(shop, &Value::Object(merged), now_iso)
    }

    /// Uninstall / shop-redact: credentials gone from disk, not just RAM.
    pub fn delete(&mut self, shop: &str) -> Result<bool, RegistryError> {
        let existed = self.shops.remove(shop).is_some();
        if existed {
            self.persist()?;
        }
        Ok(existed)
    }
}

#[cfg(unix)]
fn set_mode(path: &Path, mode: u32) {
    use std::os::unix::fs::PermissionsExt as _;
    let _ = fs::set_permissions(path, fs::Permissions::from_mode(mode));
}

#[cfg(not(unix))]
fn set_mode(_path: &Path, _mode: u32) {}

// ------------------------------------------------------------- settings
// Per-shop main toggles (`settings.mjs`). Tracking gate: enabling
// tracking REQUIRES merchant confirmation that Shopify built-in data
// sharing is OFF; the confirmation gates TRACKING ONLY, and revoking it
// disables tracking immediately. `env` mirrors the Node env object
// (`COD_MODE`, `FAIL_CLOSED` string fields).

pub const COD_MODES: [&str; 3] = ["popup", "native", "both"];
pub const FAIL_MODES: [&str; 2] = ["open", "closed"];
pub const GUARD_KEYS: [&str; 5] = [
    "phoneValidation",
    "blocklist",
    "orderRestriction",
    "codCeiling",
    "incompleteCapture",
];

fn bool_or(value: Option<&Value>, fallback: bool) -> bool {
    value.and_then(Value::as_bool).unwrap_or(fallback)
}

fn str_field(value: Option<&Value>) -> Option<&str> {
    value.and_then(Value::as_str)
}

pub fn default_settings(env: &Value) -> Value {
    let cod_mode = str_field(env.get("COD_MODE"))
        .filter(|m| COD_MODES.contains(m))
        .unwrap_or("both");
    let fail_mode = if str_field(env.get("FAIL_CLOSED")) == Some("true") {
        "closed"
    } else {
        "open"
    };
    let guards: Map<String, Value> = GUARD_KEYS
        .iter()
        .map(|k| (k.to_string(), Value::Bool(true)))
        .collect();
    json!({
        "codMode": cod_mode,
        "failMode": fail_mode,
        "guards": guards,
        "tracking": {
            "enabled": false,
            "builtInDataSharingOffConfirmed": false,
            "confirmedAt": Value::Null,
            "confirmedBy": Value::Null,
        },
        "thankYou": normalize_thank_you_config(&json!({ "enabled": true })),
    })
}

/// Lenient normalisation of stored settings; enforces the tracking
/// invariant (never on without the OFF confirmation, even if stored
/// data was hand-edited or written by an older build).
pub fn normalize_settings(raw: &Value, env: &Value) -> Value {
    let defaults = default_settings(env);
    let s = if raw.is_object() { raw } else { &Value::Null };
    let tracking_raw = s.get("tracking");
    let confirmed = bool_or(
        tracking_raw.and_then(|t| t.get("builtInDataSharingOffConfirmed")),
        false,
    );
    let enabled = confirmed && bool_or(tracking_raw.and_then(|t| t.get("enabled")), false);
    let confirmed_by = str_field(tracking_raw.and_then(|t| t.get("confirmedBy")))
        .map(|v| Value::String(v.chars().take(128).collect()))
        .unwrap_or(Value::Null);
    let guards: Map<String, Value> = GUARD_KEYS
        .iter()
        .map(|k| {
            let v = bool_or(s.get("guards").and_then(|g| g.get(*k)), true);
            (k.to_string(), Value::Bool(v))
        })
        .collect();
    json!({
        "codMode": str_field(s.get("codMode")).filter(|m| COD_MODES.contains(m))
            .unwrap_or_else(|| defaults["codMode"].as_str().unwrap_or("both")),
        "failMode": str_field(s.get("failMode")).filter(|m| FAIL_MODES.contains(m))
            .unwrap_or_else(|| defaults["failMode"].as_str().unwrap_or("open")),
        "guards": guards,
        "tracking": {
            "enabled": enabled,
            "builtInDataSharingOffConfirmed": confirmed,
            "confirmedAt": str_field(tracking_raw.and_then(|t| t.get("confirmedAt")))
                .map_or(Value::Null, |v| Value::String(v.to_string())),
            "confirmedBy": confirmed_by,
        },
        "thankYou": normalize_thank_you_config(
            s.get("thankYou").unwrap_or(&defaults["thankYou"]),
        ),
    })
}

pub fn tracking_effective(settings: &Value) -> bool {
    let normalized = normalize_settings(settings, &Value::Null);
    let tracking = &normalized["tracking"];
    tracking["enabled"].as_bool().unwrap_or(false)
        && tracking["builtInDataSharingOffConfirmed"]
            .as_bool()
            .unwrap_or(false)
}

/// Apply a merchant patch. Strict on enums and on the tracking gate;
/// unknown keys are ignored, never stored. `now_iso`/`actor` injected.
pub fn apply_settings_patch(
    existing: &Value,
    patch: &Value,
    now_iso: &str,
    actor: Option<&str>,
    env: &Value,
) -> Result<Value, SettingsError> {
    let current = normalize_settings(existing, env);
    let patch_map = patch
        .as_object()
        .ok_or_else(|| SettingsError::new("settings patch must be an object"))?;
    let mut next = current.clone();
    let next_map = match next.as_object_mut() {
        Some(map) => map,
        None => return Err(SettingsError::new("settings patch must be an object")),
    };

    if let Some(cod_mode) = patch_map.get("codMode") {
        let value = cod_mode
            .as_str()
            .filter(|m| COD_MODES.contains(m))
            .ok_or_else(|| {
                SettingsError::new(format!("codMode must be one of {}", COD_MODES.join("|")))
            })?;
        next_map.insert("codMode".to_string(), Value::String(value.to_string()));
    }
    if let Some(fail_mode) = patch_map.get("failMode") {
        let value = fail_mode
            .as_str()
            .filter(|m| FAIL_MODES.contains(m))
            .ok_or_else(|| {
                SettingsError::new(format!("failMode must be one of {}", FAIL_MODES.join("|")))
            })?;
        next_map.insert("failMode".to_string(), Value::String(value.to_string()));
    }
    if let Some(guards) = patch_map.get("guards") {
        // Node: arrays pass `typeof === 'object'` and no-op; mirror that.
        if !guards.is_object() && !guards.is_array() {
            return Err(SettingsError::new("guards must be an object"));
        }
        for key in GUARD_KEYS {
            if let Some(value) = guards.get(key) {
                let flag = value
                    .as_bool()
                    .ok_or_else(|| SettingsError::new(format!("guards.{key} must be boolean")))?;
                if let Some(guard_map) = next_map.get_mut("guards").and_then(Value::as_object_mut) {
                    guard_map.insert(key.to_string(), Value::Bool(flag));
                }
            }
        }
    }
    if let Some(thank_you) = patch_map.get("thankYou") {
        let mut merged = match current.get("thankYou") {
            Some(Value::Object(map)) => map.clone(),
            _ => Map::new(),
        };
        if let Value::Object(patch_ty) = thank_you {
            for (k, v) in patch_ty {
                merged.insert(k.clone(), v.clone());
            }
        }
        next_map.insert(
            "thankYou".to_string(),
            normalize_thank_you_config(&Value::Object(merged)),
        );
    }
    if let Some(tracking) = patch_map.get("tracking") {
        if !tracking.is_object() && !tracking.is_array() {
            return Err(SettingsError::new("tracking must be an object"));
        }
        let confirm = tracking.get("builtInDataSharingOffConfirmed");
        if let Some(value) = confirm {
            if !value.is_boolean() {
                return Err(SettingsError::new(
                    "tracking.builtInDataSharingOffConfirmed must be boolean",
                ));
            }
        }
        if let Some(value) = tracking.get("enabled") {
            if !value.is_boolean() {
                return Err(SettingsError::new("tracking.enabled must be boolean"));
            }
        }
        let current_confirmed = current["tracking"]["builtInDataSharingOffConfirmed"]
            .as_bool()
            .unwrap_or(false);
        let confirmed_after = confirm
            .and_then(Value::as_bool)
            .unwrap_or(current_confirmed);
        if tracking.get("enabled").and_then(Value::as_bool) == Some(true) && !confirmed_after {
            return Err(SettingsError::with(
                "Tracking cannot be enabled until you confirm Shopify built-in data sharing is OFF (Facebook & Instagram, Google & YouTube, TikTok channels and Settings → Customer events). This confirmation gates tracking only — COD, guards and orders keep working without it.",
                "tracking_gate_builtin_sharing_not_confirmed_off",
                422,
            ));
        }
        if let Some(tracking_map) = next_map.get_mut("tracking").and_then(Value::as_object_mut) {
            match confirm.and_then(Value::as_bool) {
                Some(true) if !current_confirmed => {
                    tracking_map.insert(
                        "confirmedAt".to_string(),
                        Value::String(now_iso.to_string()),
                    );
                    tracking_map.insert(
                        "confirmedBy".to_string(),
                        actor.map_or(Value::Null, |a| {
                            Value::String(a.chars().take(128).collect())
                        }),
                    );
                }
                Some(false) => {
                    tracking_map.insert("confirmedAt".to_string(), Value::Null);
                    tracking_map.insert("confirmedBy".to_string(), Value::Null);
                    // Revoking confirmation stops tracking now.
                    tracking_map.insert("enabled".to_string(), Value::Bool(false));
                }
                _ => {}
            }
            if let Some(value) = confirm {
                tracking_map.insert("builtInDataSharingOffConfirmed".to_string(), value.clone());
            }
            if let Some(value) = tracking.get("enabled") {
                tracking_map.insert("enabled".to_string(), value.clone());
            }
        }
    }
    Ok(normalize_settings(&next, env))
}

/// Public subset safe for checkout/theme extensions (no secrets, no actor).
pub fn public_settings(settings: &Value) -> Value {
    let s = normalize_settings(settings, &Value::Null);
    json!({
        "codMode": s["codMode"],
        "failMode": s["failMode"],
        "guards": s["guards"],
        "trackingEnabled": tracking_effective(&s),
    })
}

// ------------------------------------------- thank-you config (dependency)
// `normalizeThankYouConfig` from `thankyou.mjs`, needed by settings.
// Config-driven only: absent config means hidden, never hardcoded claims.

fn ty_text(value: Option<&Value>, max: usize) -> String {
    value
        .and_then(Value::as_str)
        .map(|s| s.trim().chars().take(max).collect())
        .unwrap_or_default()
}

/// https absolute URL, or a same-shop relative path. Anything else: "".
/// (Node additionally URL-normalises; the trimmed input is kept here.)
pub fn safe_url(value: Option<&Value>) -> String {
    let s = ty_text(value, 1000);
    if s.is_empty() {
        return s;
    }
    if s.starts_with('/') && !s.starts_with("//") {
        return s;
    }
    let lower = s.to_ascii_lowercase();
    if lower.starts_with("https://")
        && s.get(8..)
            .is_some_and(|rest| !rest.is_empty() && !rest.chars().any(char::is_whitespace))
    {
        return s;
    }
    String::new()
}

fn normalize_upsell(raw: &Value) -> Option<Value> {
    if !raw.is_object() {
        return None;
    }
    let title = ty_text(raw.get("title"), 160);
    let url = safe_url(raw.get("url"));
    if title.is_empty() || url.is_empty() {
        return None; // an upsell without a destination is dead UI
    }
    let positive = |key: &str| -> Value {
        match raw.get(key).and_then(Value::as_f64) {
            Some(n) if n > 0.0 => json!(n),
            _ => Value::Null,
        }
    };
    let image = safe_url(raw.get("imageUrl"));
    let variant = ty_text(raw.get("variantId"), 64);
    Some(json!({
        "title": title,
        "url": url,
        "price": positive("price"),
        "compareAtPrice": positive("compareAtPrice"),
        "imageUrl": if image.is_empty() { Value::Null } else { Value::String(image) },
        "variantId": if variant.is_empty() { Value::Null } else { Value::String(variant) },
    }))
}

pub fn normalize_thank_you_config(raw: &Value) -> Value {
    let r = if raw.is_object() { raw } else { &Value::Null };
    let upsell_source = r
        .get("upsells")
        .filter(|v| v.is_array())
        .or_else(|| r.get("upsellProducts").filter(|v| v.is_array()));
    let upsells: Vec<Value> = upsell_source
        .and_then(Value::as_array)
        .map(|items| items.iter().filter_map(normalize_upsell).take(4).collect())
        .unwrap_or_default();
    // Tracking template may carry {order}/{confirmation}/{shop}; the
    // literal template must itself be https.
    let template = ty_text(
        r.get("trackingUrlTemplate")
            .or_else(|| r.get("trackingUrl")),
        1000,
    );
    let probe = template
        .replace("{order}", "x")
        .replace("{confirmation}", "x")
        .replace("{shop}", "x");
    let tracking_ok = probe.to_ascii_lowercase().starts_with("https://")
        && probe.len() > 8
        && !probe.chars().any(char::is_whitespace);
    let email = ty_text(r.get("supportEmail"), 160);
    let email_ok = {
        let parts: Vec<&str> = email.split('@').collect();
        parts.len() == 2
            && parts
                .iter()
                .all(|p| !p.is_empty() && !p.chars().any(char::is_whitespace))
            && parts.get(1).is_some_and(|domain| domain.contains('.'))
    };
    let or_default = |value: String, fallback: &str| {
        if value.is_empty() {
            fallback.to_string()
        } else {
            value
        }
    };
    json!({
        "enabled": r.get("enabled").and_then(Value::as_bool) != Some(false),
        "heading": ty_text(r.get("heading"), 120),
        "showCodAmount": r.get("showCodAmount").and_then(Value::as_bool) != Some(false),
        "codMessage": or_default(
            ty_text(r.get("codMessage"), 500),
            "Please keep {amount} {currency} ready — pay in cash when your order is delivered.",
        ),
        "codReminder": or_default(
            ty_text(r.get("codReminder"), 500),
            "Cash on delivery: please keep the order amount ready for the delivery agent.",
        ),
        "manualPaymentIsCod": r.get("manualPaymentIsCod").and_then(Value::as_bool) != Some(false),
        "deliveryGuidance": ty_text(
            r.get("deliveryGuidance").or_else(|| r.get("deliveryMessage")),
            500,
        ),
        "supportPhone": ty_text(r.get("supportPhone"), 32),
        "supportWhatsapp": ty_text(
            r.get("supportWhatsapp").or_else(|| r.get("whatsapp")),
            32,
        ),
        "supportEmail": if email_ok { email } else { String::new() },
        "supportHours": ty_text(r.get("supportHours"), 120),
        "trackingUrlTemplate": if tracking_ok { template } else { String::new() },
        "trackingLabel": or_default(ty_text(r.get("trackingLabel"), 80), "Track your order"),
        "upsellHeading": or_default(ty_text(r.get("upsellHeading"), 120), "You may also like"),
        "upsells": upsells,
    })
}

// ------------------------------------------------------------------ phone
// Bangladesh mobile validation/normalisation (`phone.mjs`): canonical
// form +8801XXXXXXXXX.

/// Bangla (০-৯) and Arabic-Indic digits -> ASCII.
pub fn ascii_digits(raw: &str) -> String {
    raw.chars()
        .map(|c| match c {
            '\u{09e6}'..='\u{09ef}' => char::from_digit(c as u32 - 0x09e6, 10).unwrap_or(c),
            '\u{0660}'..='\u{0669}' => char::from_digit(c as u32 - 0x0660, 10).unwrap_or(c),
            _ => c,
        })
        .collect()
}

/// Strip spaces/dashes/parens; keep a leading `+`.
pub fn clean_phone(raw: &str) -> String {
    let stripped: String = ascii_digits(raw)
        .chars()
        .filter(|c| !c.is_whitespace() && *c != '-' && *c != '(' && *c != ')')
        .collect();
    if let Some(rest) = stripped.strip_prefix('+') {
        let digits: String = rest.chars().filter(char::is_ascii_digit).collect();
        format!("+{digits}")
    } else {
        stripped.chars().filter(char::is_ascii_digit).collect()
    }
}

/// Normalise to +8801XXXXXXXXX, or `None`. Accepts 01…, 8801…, +8801…,
/// 008801… forms. Operator prefix must be 013-019.
pub fn normalize_bd_phone(raw: &str) -> Option<String> {
    let cleaned = clean_phone(raw);
    let digits = cleaned.strip_prefix('+').unwrap_or(&cleaned);
    let local: String = if let Some(rest) = digits.strip_prefix("00880") {
        format!("0{rest}")
    } else if let Some(rest) = digits.strip_prefix("880") {
        format!("0{rest}")
    } else {
        digits.to_string()
    };
    let bytes = local.as_bytes();
    let valid = bytes.len() == 11
        && bytes.first() == Some(&b'0')
        && bytes.get(1) == Some(&b'1')
        && bytes.get(2).is_some_and(|b| (b'3'..=b'9').contains(b))
        && bytes.iter().all(u8::is_ascii_digit);
    if valid {
        Some(format!("+88{local}"))
    } else {
        None
    }
}

pub fn is_valid_bd_phone(raw: &str) -> bool {
    normalize_bd_phone(raw).is_some()
}

/// Variants EcoMate may hold for the same number (site_only matching).
pub fn phone_variants(raw: &str) -> Vec<String> {
    let Some(normalized) = normalize_bd_phone(raw) else {
        return Vec::new();
    };
    let local = format!("0{}", normalized.get(4..).unwrap_or_default());
    let mut variants = vec![
        normalized.clone(),
        normalized.get(1..).unwrap_or_default().to_string(),
        local.clone(),
        local.get(1..).unwrap_or_default().to_string(),
    ];
    variants.dedup();
    variants
}

// ----------------------------------------------------------------- bridge
// EcoMate store-bridge signing (`bridge.mjs`) — the same signed API the
// Woo companion uses. Secret held ONLY on the app server. Pure request
// specs; the caller performs HTTP. `ts` is unix seconds as a string.

pub fn sign_contact_check(secret: &str, phone: &str, ip: &str, ts: &str) -> String {
    hmac_hex(secret, &format!("{phone}.{ip}.{ts}"))
}

pub fn sign_config(secret: &str, store_id: &str, ts: &str) -> String {
    hmac_hex(secret, &format!("config.{store_id}.{ts}"))
}

pub fn sign_restriction(
    secret: &str,
    store_id: &str,
    phone: Option<&str>,
    ip: Option<&str>,
    ts: &str,
) -> String {
    hmac_hex(
        secret,
        &format!(
            "restriction.{store_id}.{}.{}.{ts}",
            phone.unwrap_or_default(),
            ip.unwrap_or_default()
        ),
    )
}

pub fn sign_tracking(secret: &str, store_id: &str, ts: &str, raw_body: &[u8]) -> String {
    let prefix = format!("{store_id}.{ts}.");
    hex_encode(&hmac_sha256(
        secret.as_bytes(),
        &[prefix.as_bytes(), raw_body],
    ))
}

pub fn sign_incomplete(secret: &str, store_id: &str, ts: &str, raw_body: &[u8]) -> String {
    let prefix = format!("incomplete.{store_id}.{ts}.");
    hex_encode(&hmac_sha256(
        secret.as_bytes(),
        &[prefix.as_bytes(), raw_body],
    ))
}

pub struct BridgeClient {
    base_url: String,
    store_id: String,
    secret: String,
}

impl BridgeClient {
    /// `base_url` = EcoMate tenant API origin, e.g. `https://<host>/api`.
    pub fn new(base_url: &str, store_id: &str, secret: &str) -> Result<Self, String> {
        if base_url.is_empty() || store_id.is_empty() || secret.is_empty() {
            return Err("BridgeClient: baseUrl, storeId, secret required".to_string());
        }
        Ok(Self {
            base_url: base_url.trim_end_matches('/').to_string(),
            store_id: store_id.to_string(),
            secret: secret.to_string(),
        })
    }

    fn get_spec(&self, path: &str, params: Vec<(String, String)>) -> RequestSpec {
        RequestSpec {
            method: "GET",
            url: format!("{}{path}?{}", self.base_url, form_query(&params)),
            headers: vec![("accept".to_string(), "application/json".to_string())],
            body: None,
        }
    }

    fn post_spec(
        &self,
        path: &str,
        body: &Value,
        ts: &str,
        sign: fn(&str, &str, &str, &[u8]) -> String,
    ) -> RequestSpec {
        let raw_body = body.to_string();
        let signature = sign(&self.secret, &self.store_id, ts, raw_body.as_bytes());
        let params = vec![
            ("storeId".to_string(), self.store_id.clone()),
            ("timestamp".to_string(), ts.to_string()),
            ("signature".to_string(), signature),
        ];
        RequestSpec {
            method: "POST",
            url: format!("{}{path}?{}", self.base_url, form_query(&params)),
            headers: vec![("content-type".to_string(), "application/json".to_string())],
            body: Some(raw_body),
        }
    }

    /// `{blocked, reasons}` — manual phone/IP blocks.
    pub fn contact_check(&self, phone: &str, ip: &str, ts: &str) -> RequestSpec {
        self.get_spec(
            "/store-bridge/v1/contact-check",
            vec![
                ("storeId".to_string(), self.store_id.clone()),
                ("phone".to_string(), phone.to_string()),
                ("ip".to_string(), ip.to_string()),
                ("timestamp".to_string(), ts.to_string()),
                (
                    "signature".to_string(),
                    sign_contact_check(&self.secret, phone, ip, ts),
                ),
            ],
        )
    }

    /// Non-secret tenant config (public pixel ids, entitlement, guards).
    pub fn config(&self, ts: &str) -> RequestSpec {
        self.get_spec(
            "/store-bridge/v1/config",
            vec![
                ("storeId".to_string(), self.store_id.clone()),
                ("timestamp".to_string(), ts.to_string()),
                (
                    "signature".to_string(),
                    sign_config(&self.secret, &self.store_id, ts),
                ),
            ],
        )
    }

    /// Restriction verdict for repeat-order limiting.
    pub fn restriction_check(&self, phone: &str, ip: &str, ts: &str) -> RequestSpec {
        self.get_spec(
            "/store-bridge/v1/restriction-check",
            vec![
                ("storeId".to_string(), self.store_id.clone()),
                ("phone".to_string(), phone.to_string()),
                ("ip".to_string(), ip.to_string()),
                ("timestamp".to_string(), ts.to_string()),
                (
                    "signature".to_string(),
                    sign_restriction(&self.secret, &self.store_id, Some(phone), Some(ip), ts),
                ),
            ],
        )
    }

    /// Server event into EcoMate tracking. Never Purchase/Refund:
    /// EcoMate sends Purchase itself.
    pub fn tracking_event(&self, body: &Value, ts: &str) -> Result<RequestSpec, String> {
        let event = body.get("eventName").and_then(Value::as_str);
        if event == Some("purchase") || event == Some("refund") {
            return Err(
                "Shopify app must never send Purchase/Refund (EcoMate sends Purchase)".to_string(),
            );
        }
        Ok(self.post_spec("/store-bridge/v1/tracking/events", body, ts, sign_tracking))
    }

    /// Incomplete-checkout capture/complete into the CheckoutLead queue.
    pub fn incomplete_order(&self, body: &Value, ts: &str) -> RequestSpec {
        self.post_spec(
            "/store-bridge/v1/incomplete-orders",
            body,
            ts,
            sign_incomplete,
        )
    }
}

// ------------------------------------------------------------------ tests
// Mirror the relevant Node tests: app.test.mjs (phone, bridge, shopify
// HMAC, scopes) + thankyou-admin.test.mjs (registry, tracking gate,
// session token, operator HMAC). Shopify-protocol cases now exercise the
// shopify_api delegation; signatures are minted test-side only.

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]
mod tests {
    use super::*;

    const API_KEY: &str = "test-client-id";
    const API_SECRET: &str = "test-client-secret";

    fn b64url(bytes: &[u8]) -> String {
        base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(bytes)
    }

    fn mint_token(claims: Value, secret: &str, alg: &str) -> String {
        let now = now_unix_sec();
        let mut payload = json!({
            "iss": "https://demo.myshopify.com/admin",
            "dest": "https://demo.myshopify.com",
            "aud": API_KEY, "sub": "staff-1", "sid": "sid-1",
            "exp": now + 60, "nbf": now - 5, "iat": now,
        });
        if let (Some(base), Some(extra)) = (payload.as_object_mut(), claims.as_object()) {
            for (k, v) in extra {
                base.insert(k.clone(), v.clone());
            }
        }
        let header = b64url(json!({ "alg": alg, "typ": "JWT" }).to_string().as_bytes());
        let body = b64url(payload.to_string().as_bytes());
        let sig = if alg == "none" {
            String::new()
        } else {
            b64url(&hmac_sha256(
                secret.as_bytes(),
                &[format!("{header}.{body}").as_bytes()],
            ))
        };
        format!("{header}.{body}.{sig}")
    }

    fn tmp_registry_file() -> PathBuf {
        let dir =
            std::env::temp_dir().join(format!("ecomate-reg-{}", hex_encode(&random_bytes::<6>())));
        dir.join("shops.enc.json")
    }

    #[test]
    fn phone_bd_normalisation_forms() {
        assert_eq!(
            normalize_bd_phone("01712345678").as_deref(),
            Some("+8801712345678")
        );
        assert_eq!(
            normalize_bd_phone("+880 1712-345678").as_deref(),
            Some("+8801712345678")
        );
        assert_eq!(
            normalize_bd_phone("8801712345678").as_deref(),
            Some("+8801712345678")
        );
        assert_eq!(
            normalize_bd_phone("008801712345678").as_deref(),
            Some("+8801712345678")
        );
        assert_eq!(normalize_bd_phone("01212345678"), None); // bad operator prefix
        assert_eq!(normalize_bd_phone("0171234567"), None);
        assert_eq!(normalize_bd_phone(""), None);
        assert!(phone_variants("01712345678").contains(&"+8801712345678".to_string()));
        assert_eq!(
            phone_variants("01712345678"),
            vec![
                "+8801712345678",
                "8801712345678",
                "01712345678",
                "1712345678"
            ]
        );
        // Bangla digits type the same number.
        assert_eq!(
            normalize_bd_phone("০১৭১২৩৪৫৬৭৮").as_deref(),
            Some("+8801712345678")
        );
        assert!(is_valid_bd_phone("(01712) 345-678"));
    }

    #[test]
    fn bridge_signatures_match_backend_formats() {
        let secret = "s3cret";
        let h = |m: &str| hmac_hex(secret, m);
        assert_eq!(
            sign_contact_check(secret, "+8801", "1.2.3.4", "123"),
            h("+8801.1.2.3.4.123")
        );
        assert_eq!(sign_config(secret, "store1", "123"), h("config.store1.123"));
        assert_eq!(
            sign_restriction(secret, "store1", Some("+8801"), Some(""), "123"),
            h("restriction.store1.+8801..123")
        );
        assert_eq!(
            sign_tracking(secret, "store1", "123", br#"{"a":1}"#),
            h(r#"store1.123.{"a":1}"#)
        );
        assert_eq!(
            sign_incomplete(secret, "store1", "123", br#"{"a":1}"#),
            h(r#"incomplete.store1.123.{"a":1}"#)
        );
    }

    #[test]
    fn bridge_client_refuses_purchase_and_builds_specs() {
        let client = BridgeClient::new("https://x/api/", "s", "k").unwrap();
        let err = client.tracking_event(&json!({ "eventName": "purchase" }), "123");
        assert!(err.unwrap_err().contains("never send Purchase"));
        let spec = client.config("123");
        assert_eq!(spec.method, "GET");
        assert!(
            spec.url
                .starts_with("https://x/api/store-bridge/v1/config?storeId=s&")
        );
        let post = client.incomplete_order(&json!({ "phone": "+8801" }), "123");
        assert_eq!(post.method, "POST");
        assert_eq!(post.body.as_deref(), Some(r#"{"phone":"+8801"}"#));
    }

    #[test]
    fn shop_domain_validation() {
        assert!(is_valid_shop_domain("x.myshopify.com"));
        assert!(is_valid_shop_domain("My-Shop.myshopify.com"));
        assert!(!is_valid_shop_domain("evil.com"));
        assert!(!is_valid_shop_domain("-x.myshopify.com"));
        assert!(!is_valid_shop_domain("x.myshopify.com.evil.com"));
        assert!(!is_valid_shop_domain(""));
    }

    #[test]
    fn webhook_hmac_via_crate() {
        let body = br#"{"id":1}"#;
        let digest =
            base64::engine::general_purpose::STANDARD.encode(hmac_sha256(b"secret", &[body]));
        let headers = vec![
            ("x-shopify-topic".to_string(), "orders/create".to_string()),
            (
                "x-shopify-shop-domain".to_string(),
                "demo.myshopify.com".to_string(),
            ),
            ("x-shopify-hmac-sha256".to_string(), digest),
        ];
        let webhook = verify_webhook(&headers, body, "secret").unwrap();
        assert_eq!(webhook.topic(), "orders/create");
        assert!(verify_webhook(&headers, body, "wrong").is_err());
    }

    #[test]
    fn oauth_callback_hmac_via_crate() {
        let auth = ShopifyAppAuth::new(API_KEY, API_SECRET);
        let ts = now_unix_sec().to_string();
        let message = format!("code=abc&shop=x.myshopify.com&state=st1&timestamp={ts}");
        let hmac = hmac_hex(API_SECRET, &message);
        let query = format!("code=abc&shop=x.myshopify.com&state=st1&timestamp={ts}&hmac={hmac}");
        let callback = auth.verify_oauth_query(&query).unwrap();
        assert_eq!(callback.get("state"), Some("st1"));
        let bad = format!("code=abc&shop=x.myshopify.com&timestamp={ts}&hmac=deadbeef");
        assert!(auth.verify_oauth_query(&bad).is_err());
    }

    #[test]
    fn app_proxy_signature_via_crate() {
        let auth = ShopifyAppAuth::new(API_KEY, API_SECRET);
        let ts = now_unix_sec().to_string();
        // Sorted `name=value` strings concatenated, signature excluded.
        let message = format!("path_prefix=/apps/ecomateshop=demo.myshopify.comtimestamp={ts}");
        let signature = hmac_hex(API_SECRET, &message);
        let query = format!(
            "shop=demo.myshopify.com&path_prefix=%2Fapps%2Fecomate&timestamp={ts}&signature={signature}"
        );
        assert!(auth.verify_app_proxy(&query).is_ok());
        assert!(
            auth.verify_app_proxy(&format!(
                "shop=demo.myshopify.com&timestamp={ts}&signature=deadbeef"
            ))
            .is_err()
        );
    }

    #[test]
    fn install_url_via_crate() {
        let auth = ShopifyAppAuth::new(API_KEY, API_SECRET);
        let (url, state) = auth
            .install_url(
                "demo.myshopify.com",
                "https://app.example/auth/callback",
                &SCOPES,
                Some("state-1"),
            )
            .unwrap();
        assert_eq!(state, "state-1");
        assert!(url.starts_with("https://demo.myshopify.com/admin/oauth/authorize?"));
        assert!(url.contains("client_id=test-client-id"));
        assert!(url.contains("state=state-1"));
        assert!(
            auth.install_url("evil.com", "https://app.example/cb", &SCOPES, None)
                .is_err()
        );
        let (_, generated) = auth
            .install_url(
                "demo.myshopify.com",
                "https://app.example/cb",
                &SCOPES,
                None,
            )
            .unwrap();
        assert_eq!(generated.len(), 32); // 16 random bytes, hex
    }

    #[test]
    fn scopes_match_toml_set() {
        // shopify.app.toml: read_orders,read_draft_orders,write_draft_orders,
        // read_products,read_checkouts,write_pixels,read_customer_events,
        // read_script_tags
        assert_eq!(SCOPES.len(), 8);
        assert!(SCOPES.contains(&"write_draft_orders"));
        assert!(!SCOPES.contains(&"write_orders"));
        assert!(!SCOPES.contains(&"read_customers"));
    }

    #[test]
    fn session_token_valid_and_rejections() {
        let auth = ShopifyAppAuth::new(API_KEY, API_SECRET);
        let session = auth.verify_session_token(&mint_token(json!({}), API_SECRET, "HS256"));
        assert!(session.is_ok());
        let now = now_unix_sec();
        for token in [
            mint_token(json!({ "exp": now - 3600 }), API_SECRET, "HS256"),
            mint_token(json!({ "aud": "other-app" }), API_SECRET, "HS256"),
            mint_token(
                json!({ "iss": "https://evil.myshopify.com/admin" }),
                API_SECRET,
                "HS256",
            ),
            mint_token(json!({}), API_SECRET, "none"),
            mint_token(json!({}), "wrong", "HS256"),
            "not-a-jwt".to_string(),
        ] {
            assert!(auth.verify_session_token(&token).is_err(), "token: {token}");
        }
    }

    #[test]
    fn operator_hmac_and_authorize_admin() {
        let auth = ShopifyAppAuth::new(API_KEY, API_SECRET);
        let now = now_unix_sec();
        let body = r#"{"shop":"demo.myshopify.com"}"#;
        let sig = sign_admin_request(
            API_SECRET,
            "POST",
            "/api/admin/sync",
            "demo.myshopify.com",
            now,
            body.as_bytes(),
        );
        let headers = vec![
            ("x-ecomate-admin-timestamp".to_string(), now.to_string()),
            ("x-ecomate-admin-hmac".to_string(), sig),
        ];
        let identity = authorize_admin(
            &auth,
            &headers,
            "POST",
            "/api/admin/sync",
            body.as_bytes(),
            Some("demo.myshopify.com"),
            now,
        )
        .unwrap();
        assert_eq!(identity.via, "admin_hmac");
        let bad = vec![
            ("x-ecomate-admin-timestamp".to_string(), now.to_string()),
            ("x-ecomate-admin-hmac".to_string(), "deadbeef".to_string()),
        ];
        assert!(
            authorize_admin(
                &auth,
                &bad,
                "POST",
                "/api/admin/sync",
                body.as_bytes(),
                Some("demo.myshopify.com"),
                now,
            )
            .is_err()
        );
        // Unauthenticated refused; session token works; mismatch 403.
        assert!(authorize_admin(&auth, &[], "GET", "/api/admin", b"", None, now).is_err());
        let bearer = vec![(
            "authorization".to_string(),
            format!("Bearer {}", mint_token(json!({}), API_SECRET, "HS256")),
        )];
        let identity =
            authorize_admin(&auth, &bearer, "GET", "/api/admin", b"", None, now).unwrap();
        assert_eq!(identity.shop, "demo.myshopify.com");
        let mismatch = authorize_admin(
            &auth,
            &bearer,
            "GET",
            "/api/admin",
            b"",
            Some("other.myshopify.com"),
            now,
        )
        .unwrap_err();
        assert_eq!(mismatch.status, 403);
        assert_eq!(mismatch.code, "shop_mismatch");
    }

    #[test]
    fn registry_survives_restart_encrypted_uninstall_deletes() {
        let file = tmp_registry_file();
        let key = generate_registry_key();
        let mut reg = ShopRegistry::open_with_key_str(&file, &key).unwrap();
        reg.set(
            "demo.myshopify.com",
            &json!({
                "shop": "demo.myshopify.com",
                "accessToken": "shpat_SECRET_TOKEN",
                "ecomate": {
                    "baseUrl": "https://tenant.example/api",
                    "storeId": "store-1",
                    "secret": "bridge-SECRET",
                },
                "settings": default_settings(&Value::Null),
                "configCache": { "at": 1, "config": { "serverTokens": "must-not-persist" } },
            }),
            "2026-12-13T00:00:00.000Z",
        )
        .unwrap();
        let on_disk = fs::read_to_string(&file).unwrap();
        assert!(!on_disk.contains("shpat_SECRET_TOKEN"));
        assert!(!on_disk.contains("bridge-SECRET"));
        assert!(!on_disk.contains("must-not-persist"));
        let envelope: Value = serde_json::from_str(&on_disk).unwrap();
        assert_eq!(envelope["v"], json!(1));
        assert_eq!(envelope["alg"], json!("aes-256-gcm"));

        let mut reopened = ShopRegistry::open_with_key_str(&file, &key).unwrap();
        let entry = reopened.get("demo.myshopify.com").unwrap();
        assert_eq!(entry["accessToken"], json!("shpat_SECRET_TOKEN"));
        assert_eq!(entry["ecomate"]["storeId"], json!("store-1"));
        assert!(entry.get("configCache").is_none());
        assert_eq!(entry["installedAt"], json!("2026-12-13T00:00:00.000Z"));

        reopened
            .update(
                "demo.myshopify.com",
                &json!({ "lastSyncAt": "2026-12-13T00:00:00Z" }),
                "2026-12-14T00:00:00.000Z",
            )
            .unwrap();
        let again = ShopRegistry::open_with_key_str(&file, &key).unwrap();
        assert_eq!(
            again.get("demo.myshopify.com").unwrap()["lastSyncAt"],
            json!("2026-12-13T00:00:00Z")
        );

        assert!(reopened.delete("demo.myshopify.com").unwrap());
        let after = ShopRegistry::open_with_key_str(&file, &key).unwrap();
        assert!(!after.has("demo.myshopify.com"));
        let _ = fs::remove_dir_all(file.parent().unwrap());
    }

    #[test]
    fn registry_wrong_key_corrupt_missing_key_fail_closed() {
        let file = tmp_registry_file();
        let key = generate_registry_key();
        let mut reg = ShopRegistry::open_with_key_str(&file, &key).unwrap();
        reg.set(
            "a.myshopify.com",
            &json!({ "shop": "a.myshopify.com", "accessToken": "t" }),
            "2026-12-13T00:00:00.000Z",
        )
        .unwrap();
        let wrong = ShopRegistry::open_with_key_str(&file, &generate_registry_key());
        assert!(wrong.err().unwrap().0.contains("decryption failed"));
        assert!(
            parse_registry_key("")
                .unwrap_err()
                .0
                .contains("SHOP_REGISTRY_KEY is required")
        );
        assert!(
            parse_registry_key("too-short")
                .unwrap_err()
                .0
                .contains("exactly 32 bytes")
        );
        assert_eq!(
            parse_registry_key(&hex_encode(&[7u8; 32])).unwrap().len(),
            32
        );
        // base64url without padding also parses (Node leniency).
        let url_key = base64::engine::general_purpose::URL_SAFE_NO_PAD.encode([9u8; 32]);
        assert_eq!(parse_registry_key(&url_key).unwrap(), [9u8; 32]);
        fs::write(&file, "not json").unwrap();
        let corrupt = ShopRegistry::open_with_key_str(&file, &key);
        assert!(corrupt.err().unwrap().0.contains("corrupt"));
        assert_eq!(fs::read_to_string(&file).unwrap(), "not json"); // untouched
        let _ = fs::remove_dir_all(file.parent().unwrap());
    }

    #[test]
    fn tracking_gate_confirmation_required() {
        let s = default_settings(&Value::Null);
        assert_eq!(s["codMode"], json!("both"));
        assert_eq!(s["failMode"], json!("open"));
        let err = apply_settings_patch(
            &s,
            &json!({ "tracking": { "enabled": true } }),
            "2026-12-13T00:00:00.000Z",
            None,
            &Value::Null,
        )
        .unwrap_err();
        assert_eq!(err.code, "tracking_gate_builtin_sharing_not_confirmed_off");
        assert_eq!(err.status, 422);
        // COD/guards changes need no confirmation.
        let cod_only = apply_settings_patch(
            &s,
            &json!({ "codMode": "popup", "failMode": "closed", "guards": { "codCeiling": false } }),
            "2026-12-13T00:00:00.000Z",
            None,
            &Value::Null,
        )
        .unwrap();
        assert_eq!(cod_only["codMode"], json!("popup"));
        assert!(!tracking_effective(&cod_only));

        let on = apply_settings_patch(
            &s,
            &json!({ "tracking": { "builtInDataSharingOffConfirmed": true, "enabled": true } }),
            "2026-12-13T00:00:00.000Z",
            Some("staff-42"),
            &Value::Null,
        )
        .unwrap();
        assert!(tracking_effective(&on));
        assert_eq!(on["tracking"]["confirmedBy"], json!("staff-42"));
        assert!(on["tracking"]["confirmedAt"].is_string());

        let revoked = apply_settings_patch(
            &on,
            &json!({ "tracking": { "builtInDataSharingOffConfirmed": false } }),
            "2026-12-14T00:00:00.000Z",
            None,
            &Value::Null,
        )
        .unwrap();
        assert_eq!(revoked["tracking"]["enabled"], json!(false));
        assert_eq!(revoked["tracking"]["confirmedAt"], Value::Null);

        // Stored-data invariant: enabled without confirmation -> off.
        let normalized =
            normalize_settings(&json!({ "tracking": { "enabled": true } }), &Value::Null);
        assert_eq!(normalized["tracking"]["enabled"], json!(false));
        assert!(
            apply_settings_patch(
                &s,
                &json!({ "codMode": "sometimes" }),
                "2026-12-13T00:00:00.000Z",
                None,
                &Value::Null,
            )
            .is_err()
        );
        assert!(
            apply_settings_patch(
                &s,
                &json!({ "failMode": "shrug" }),
                "2026-12-13T00:00:00.000Z",
                None,
                &Value::Null,
            )
            .is_err()
        );
        // Public subset: no actor, effective flag only.
        let public = public_settings(&on);
        assert_eq!(public["trackingEnabled"], json!(true));
        assert!(public.get("tracking").is_none());
    }

    #[test]
    fn thank_you_normalize_spot_checks() {
        let cfg = normalize_thank_you_config(&json!({
            "enabled": true,
            "trackingUrlTemplate": "https://track.example/orders/{confirmation}",
            "supportEmail": "not-an-email",
            "upsells": [
                { "title": "Add-on A", "url": "/products/a", "price": 299 },
                { "title": "No link", "url": "javascript:alert(1)" },
            ],
        }));
        assert_eq!(cfg["upsells"].as_array().unwrap().len(), 1);
        assert_eq!(cfg["supportEmail"], json!(""));
        assert_eq!(
            cfg["trackingUrlTemplate"],
            json!("https://track.example/orders/{confirmation}")
        );
        assert_eq!(
            normalize_thank_you_config(&json!({ "enabled": false }))["enabled"],
            json!(false)
        );
    }

    #[test]
    fn token_forms_and_response_parse() {
        let (url, form) = token_exchange_form("demo.myshopify.com", "id", "secret", "code1", true);
        assert_eq!(url, "https://demo.myshopify.com/admin/oauth/access_token");
        assert!(form.contains(&("expiring".to_string(), "1".to_string())));
        let (_, form) = token_refresh_form("demo.myshopify.com", "id", "secret", "rt1");
        assert!(form.contains(&("grant_type".to_string(), "refresh_token".to_string())));
        let parsed = parse_token_response(
            &json!({
                "access_token": "shpat_x", "scope": "read_orders",
                "expires_in": 3600, "refresh_token": "rt2",
                "refresh_token_expires_in": 86400,
            }),
            1_000,
        )
        .unwrap();
        assert_eq!(parsed.expires_at, Some(4_600));
        assert_eq!(parsed.refresh_token_expires_at, Some(87_400));
        assert!(parse_token_response(&json!({}), 0).is_none());
    }

    #[test]
    fn graphql_spec_helpers() {
        let (mutation, variables, _) = web_pixel_sync_mutation(
            &json!({ "webPixels": { "nodes": [{ "id": "gid://pixel/1" }] } }),
            &json!({ "a": 1 }),
        );
        assert!(mutation.contains("webPixelUpdate"));
        assert_eq!(variables["id"], json!("gid://pixel/1"));
        let (mutation, _, _) =
            web_pixel_sync_mutation(&json!({ "webPixels": { "nodes": [] } }), &json!({}));
        assert!(mutation.contains("webPixelCreate"));
        assert_eq!(
            user_errors(
                &json!({ "metafieldsSet": { "userErrors": [{ "message": "bad" }] } }),
                "metafieldsSet",
            ),
            vec!["bad".to_string()]
        );
    }

    #[test]
    fn iso8601_utc_conversion() {
        assert_eq!(iso8601_utc(0), "1970-01-01T00:00:00.000Z");
        assert_eq!(iso8601_utc(1_767_225_600), "2026-01-01T00:00:00.000Z");
    }
}
