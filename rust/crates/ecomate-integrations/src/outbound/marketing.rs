//! Marketing OAuth provider clients (wave 19): Meta / Google Ads /
//! TikTok authorize URLs, code exchange, ad-account listing, token
//! refresh/revoke, console app-config parsing, signed OAuth state.
//! Node evidence: `marketing/oauth/marketing-oauth.{providers,
//! apps.client,state}.ts` on main. Pure builders/parsers are
//! golden-tested; HTTP legs never run in tests. Secrets are never
//! logged; where Node put a token/secret in a query string and the
//! provider accepts a header/body instead, header/body wins (Meta
//! `access_token` -> Authorization; TikTok advertiser/get keeps
//! Node's query shape — that endpoint requires it).

use std::time::Duration;

use base64::Engine as _;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use hmac::{Hmac, KeyInit, Mac};
use serde_json::{Value, json};
use sha2::Sha256;

use super::provider::urlenc;

/// Node `DEFAULT_META_GRAPH_VERSION`.
pub const DEFAULT_META_GRAPH_VERSION: &str = "v23.0";
/// Node `DEFAULT_GOOGLE_ADS_API_VERSION`.
pub const DEFAULT_GOOGLE_ADS_API_VERSION: &str = "v21";
/// Node state TTL: 15 minutes.
pub const STATE_TTL_MS: i64 = 15 * 60 * 1000;

/// OAuth provider slug (internal spelling; aliases resolved by caller).
pub fn is_oauth_provider(s: &str) -> bool {
    matches!(s, "facebook" | "google_ads" | "tiktok")
}
/// Console/route alias -> internal slug (Node PROVIDER_ALIASES).
pub fn resolve_provider(param: &str) -> Option<&'static str> {
    match param {
        "meta" | "facebook" => Some("facebook"),
        "google" | "google_ads" => Some("google_ads"),
        "tiktok" => Some("tiktok"),
        _ => None,
    }
}
/// Callback path segment (Node CALLBACK_SEGMENT).
pub fn callback_segment(provider: &str) -> &'static str {
    match provider {
        "facebook" => "meta",
        "google_ads" => "google",
        _ => "tiktok",
    }
}
/// Human label for not-configured message (Node PROVIDER_LABEL).
pub fn provider_label(provider: &str) -> &'static str {
    match provider {
        "facebook" => "Meta Ads",
        "google_ads" => "Google Ads",
        _ => "TikTok Ads",
    }
}

/// Console marketing-OAuth app config (secrets: never log/return).
#[derive(Clone, Default)]
pub struct OAuthApps {
    /// Console row stored at all.
    pub stored: bool,
    /// Meta enabled.
    pub fb_enabled: bool,
    /// Meta app id.
    pub fb_app_id: Option<String>,
    /// Meta app secret.
    pub fb_app_secret: Option<String>,
    /// Login-for-Business config id.
    pub fb_config_id: Option<String>,
    /// Graph version override.
    pub fb_graph_version: Option<String>,
    /// Google enabled.
    pub gg_enabled: bool,
    /// Google client id.
    pub gg_client_id: Option<String>,
    /// Google client secret.
    pub gg_client_secret: Option<String>,
    /// Google Ads developer token.
    pub gg_developer_token: Option<String>,
    /// Google manager customer id (dashes stripped).
    pub gg_login_customer_id: Option<String>,
    /// Google Ads API version override.
    pub gg_api_version: Option<String>,
    /// TikTok enabled.
    pub tt_enabled: bool,
    /// TikTok app id.
    pub tt_app_id: Option<String>,
    /// TikTok app secret.
    pub tt_secret: Option<String>,
    /// TikTok advertiser authorization URL override.
    pub tt_auth_url: Option<String>,
}
impl std::fmt::Debug for OAuthApps {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("OAuthApps")
            .field("stored", &self.stored)
            .field("fb_enabled", &self.fb_enabled)
            .field("gg_enabled", &self.gg_enabled)
            .field("tt_enabled", &self.tt_enabled)
            .finish_non_exhaustive()
    }
}
fn s(v: Option<&Value>) -> Option<String> {
    v.and_then(Value::as_str)
        .map(str::trim)
        .filter(|x| !x.is_empty())
        .map(str::to_string)
}
fn rec<'a>(v: &'a Value, keys: &[&str]) -> &'a Value {
    for k in keys {
        if let Some(x) = v.get(k).filter(|x| x.is_object()) {
            return x;
        }
    }
    &Value::Null
}
/// Node `parseMarketingOAuthApps` (meta/google console keys mapped).
pub fn parse_apps(body: &Value) -> OAuthApps {
    let meta = rec(body, &["facebook", "meta"]);
    let google = rec(body, &["google_ads", "google"]);
    let tiktok = rec(body, &["tiktok"]);
    let en = |v: &Value| v.get("enabled").and_then(Value::as_bool) == Some(true);
    OAuthApps {
        stored: body.get("stored").and_then(Value::as_bool) == Some(true),
        fb_enabled: en(meta),
        fb_app_id: s(meta.get("appId")),
        fb_app_secret: s(meta.get("appSecret")),
        fb_config_id: s(meta.get("configId")),
        fb_graph_version: s(meta.get("graphVersion")),
        gg_enabled: en(google),
        gg_client_id: s(google.get("clientId")),
        gg_client_secret: s(google.get("clientSecret")),
        gg_developer_token: s(google.get("developerToken")),
        gg_login_customer_id: s(google.get("loginCustomerId")).map(|x| x.replace('-', "")),
        gg_api_version: s(google.get("apiVersion")),
        tt_enabled: en(tiktok),
        tt_app_id: s(tiktok.get("appId")),
        tt_secret: s(tiktok.get("secret")),
        tt_auth_url: s(tiktok.get("authUrl")),
    }
}
/// Node `marketingProviderConfigured` — per-provider, fail closed.
pub fn provider_configured(apps: &OAuthApps, provider: &str) -> bool {
    match provider {
        "facebook" => apps.fb_enabled && apps.fb_app_id.is_some() && apps.fb_app_secret.is_some(),
        "google_ads" => {
            apps.gg_enabled
                && apps.gg_client_id.is_some()
                && apps.gg_client_secret.is_some()
                && apps.gg_developer_token.is_some()
        }
        "tiktok" => {
            if !apps.tt_enabled || apps.tt_app_id.is_none() || apps.tt_secret.is_none() {
                return false;
            }
            match &apps.tt_auth_url {
                None => true,
                Some(u) => u.starts_with("https://"),
            }
        }
        _ => false,
    }
}
/// Node availability: booleans only.
pub fn availability(apps: &OAuthApps) -> Value {
    Value::Array(
        ["facebook", "google_ads", "tiktok"]
            .iter()
            .map(|p| json!({"provider": p, "configured": provider_configured(apps, p)}))
            .collect(),
    )
}
/// Validated Graph version or default (Node regex `^v\d+\.\d+$`).
pub fn meta_graph_version(apps: &OAuthApps) -> String {
    match &apps.fb_graph_version {
        Some(v) if valid_version(v, true) => v.clone(),
        _ => DEFAULT_META_GRAPH_VERSION.into(),
    }
}
/// Validated Google Ads version or default (`^v\d+$`).
pub fn google_ads_version(apps: &OAuthApps) -> String {
    match &apps.gg_api_version {
        Some(v) if valid_version(v, false) => v.clone(),
        _ => DEFAULT_GOOGLE_ADS_API_VERSION.into(),
    }
}
fn valid_version(v: &str, dotted: bool) -> bool {
    let Some(rest) = v.strip_prefix('v') else {
        return false;
    };
    if dotted {
        let mut it = rest.split('.');
        matches!((it.next(), it.next(), it.next()),
            (Some(a), Some(b), None)
            if !a.is_empty() && !b.is_empty()
                && a.bytes().all(|c| c.is_ascii_digit())
                && b.bytes().all(|c| c.is_ascii_digit()))
    } else {
        !rest.is_empty() && rest.bytes().all(|c| c.is_ascii_digit())
    }
}

/// Node `buildAuthorizeUrl`. Caller checked `provider_configured`.
pub fn build_authorize_url(
    provider: &str,
    apps: &OAuthApps,
    redirect_uri: &str,
    state: &str,
) -> String {
    let q = |pairs: &[(&str, &str)]| {
        pairs
            .iter()
            .map(|(k, v)| format!("{k}={}", urlenc(v)))
            .collect::<Vec<_>>()
            .join("&")
    };
    match provider {
        "facebook" => {
            let mut pairs = vec![
                ("client_id", apps.fb_app_id.as_deref().unwrap_or("")),
                ("redirect_uri", redirect_uri),
                ("state", state),
                ("response_type", "code"),
            ];
            if let Some(c) = &apps.fb_config_id {
                pairs.push(("config_id", c));
            } else {
                pairs.push(("scope", "ads_read,ads_management"));
            }
            format!(
                "https://www.facebook.com/{}/dialog/oauth?{}",
                meta_graph_version(apps),
                q(&pairs)
            )
        }
        "google_ads" => format!(
            "https://accounts.google.com/o/oauth2/v2/auth?{}",
            q(&[
                ("client_id", apps.gg_client_id.as_deref().unwrap_or("")),
                ("redirect_uri", redirect_uri),
                ("response_type", "code"),
                ("scope", "https://www.googleapis.com/auth/adwords openid"),
                ("access_type", "offline"),
                ("prompt", "consent"),
                ("state", state),
            ])
        ),
        _ => {
            let base = apps
                .tt_auth_url
                .as_deref()
                .unwrap_or("https://business-api.tiktok.com/portal/auth");
            let sep = if base.contains('?') { "&" } else { "?" };
            let mut url = base.to_string();
            if !base.contains("app_id=") {
                url.push_str(&format!(
                    "{sep}app_id={}",
                    urlenc(apps.tt_app_id.as_deref().unwrap_or(""))
                ));
                url.push_str(&format!(
                    "&state={}&redirect_uri={}",
                    urlenc(state),
                    urlenc(redirect_uri)
                ));
            } else {
                url.push_str(&format!(
                    "{sep}state={}&redirect_uri={}",
                    urlenc(state),
                    urlenc(redirect_uri)
                ));
            }
            url
        }
    }
}

/// Node `isSafeMarketingOAuthReturnTo`.
pub fn is_safe_return_to(v: &str) -> bool {
    if v.len() > 2048 {
        return false;
    }
    let Some((scheme, rest)) = v.split_once("://") else {
        return false;
    };
    let host = rest.split(['/', '?', '#']).next().unwrap_or("");
    if host.is_empty() || host.contains('@') {
        return false;
    }
    match scheme {
        "https" => true,
        "http" => {
            let h = host.split(':').next().unwrap_or("");
            h == "localhost" || h == "127.0.0.1"
        }
        _ => false,
    }
}

/// Signed-state payload (Node MarketingOAuthState).
#[derive(Debug, Clone, PartialEq)]
pub struct OAuthState {
    /// Provider slug.
    pub provider: String,
    /// Tenant id.
    pub tenant_id: String,
    /// User id.
    pub user_id: String,
    /// Reconnect target connection id.
    pub reconnect_connection_id: Option<String>,
    /// Admin return URL.
    pub return_to: Option<String>,
}
fn mac(secret: &str, body: &str) -> Option<String> {
    let mut m = Hmac::<Sha256>::new_from_slice(secret.as_bytes()).ok()?;
    m.update(body.as_bytes());
    Some(URL_SAFE_NO_PAD.encode(m.finalize().into_bytes()))
}
/// Node `signMarketingOAuthState`: base64url(JSON).base64url(HMAC).
pub fn sign_state(st: &OAuthState, secret: &str, nonce: &str, now_ms: i64) -> Option<String> {
    let mut payload = json!({
        "kind": "marketing-oauth", "provider": st.provider,
        "tenantId": st.tenant_id, "userId": st.user_id,
        "nonce": nonce, "exp": now_ms + STATE_TTL_MS,
    });
    if let Some(r) = &st.reconnect_connection_id {
        payload["reconnectConnectionId"] = json!(r);
    }
    if let Some(r) = &st.return_to {
        payload["returnTo"] = json!(r);
    }
    let body = URL_SAFE_NO_PAD.encode(payload.to_string().as_bytes());
    Some(format!("{body}.{}", mac(secret, &body)?))
}
/// Node `verifyMarketingOAuthState`: None for ANY failure.
pub fn verify_state(token: &str, secret: &str, now_ms: i64) -> Option<OAuthState> {
    let (body, sig) = token.rsplit_once('.')?;
    if body.is_empty() {
        return None;
    }
    let expected = mac(secret, body)?;
    // Constant-time compare (length leak matches Node).
    if sig.len() != expected.len()
        || sig
            .bytes()
            .zip(expected.bytes())
            .fold(0u8, |a, (x, y)| a | (x ^ y))
            != 0
    {
        return None;
    }
    let raw = URL_SAFE_NO_PAD.decode(body).ok()?;
    let p: Value = serde_json::from_slice(&raw).ok()?;
    if p.get("kind").and_then(Value::as_str) != Some("marketing-oauth") {
        return None;
    }
    let provider = p.get("provider")?.as_str()?;
    if !is_oauth_provider(provider) {
        return None;
    }
    let tenant_id = p.get("tenantId")?.as_str().filter(|x| !x.is_empty())?;
    let user_id = p.get("userId")?.as_str().filter(|x| !x.is_empty())?;
    p.get("nonce")?.as_str().filter(|x| !x.is_empty())?;
    let return_to = match p.get("returnTo") {
        None => None,
        Some(v) => Some(v.as_str().filter(|x| is_safe_return_to(x))?.to_string()),
    };
    let reconnect = match p.get("reconnectConnectionId") {
        None => None,
        Some(v) => Some(v.as_str()?.to_string()),
    };
    let exp = p.get("exp")?.as_i64()?;
    if exp <= now_ms {
        return None;
    }
    Some(OAuthState {
        provider: provider.into(),
        tenant_id: tenant_id.into(),
        user_id: user_id.into(),
        reconnect_connection_id: reconnect,
        return_to,
    })
}

/// Provider failure (Node MarketingOAuthProviderError).
#[derive(Debug)]
pub struct OAuthError {
    /// Caller-facing message (truncated, no secrets).
    pub message: String,
    /// invalid_grant-style: reconnect required.
    pub reconnect_required: bool,
}
impl std::fmt::Display for OAuthError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.message)
    }
}
impl std::error::Error for OAuthError {}
fn err(message: impl Into<String>, reconnect: bool) -> OAuthError {
    OAuthError {
        message: message.into().chars().take(300).collect(),
        reconnect_required: reconnect,
    }
}
/// Node fetchJson error shaping from a parsed error body.
pub fn provider_error_body(status: u16, body: &Value) -> OAuthError {
    let raw = body
        .pointer("/error/message")
        .and_then(Value::as_str)
        .or_else(|| body.get("error_description").and_then(Value::as_str))
        .or_else(|| body.get("message").and_then(Value::as_str))
        .map(str::to_string)
        .unwrap_or_else(|| format!("HTTP {status}"));
    let lower = raw.to_lowercase();
    let reconnect = body.get("error").and_then(Value::as_str) == Some("invalid_grant")
        || body.pointer("/error/code").and_then(Value::as_i64) == Some(190)
        || lower.contains("invalid_grant")
        || lower.contains("expired")
        || lower.contains("revoked");
    err(raw, reconnect)
}

/// Exchanged token set (Node OAuthTokenSet; secrets, never log).
#[derive(Clone, Default)]
pub struct TokenSet {
    /// Access token.
    pub access_token: String,
    /// Refresh token.
    pub refresh_token: Option<String>,
    /// Seconds to expiry; None = non-expiring.
    pub expires_in: Option<i64>,
    /// Provider user id.
    pub provider_user_id: Option<String>,
    /// Provider business/manager id.
    pub provider_business_id: Option<String>,
    /// Token type label stored on the connection.
    pub token_type: String,
    /// TikTok advertiser ids from exchange.
    pub advertiser_ids: Vec<String>,
}
impl std::fmt::Debug for TokenSet {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("TokenSet")
            .field("token_type", &self.token_type)
            .field("expires_in", &self.expires_in)
            .finish_non_exhaustive()
    }
}
/// One provider ad account (Node ProviderAdAccount).
#[derive(Debug, Clone, PartialEq)]
pub struct ProviderAdAccount {
    /// Provider-side account id.
    pub provider_account_id: String,
    /// Display name.
    pub name: String,
    /// Currency code.
    pub currency: Option<String>,
    /// Timezone name.
    pub timezone: Option<String>,
    /// Provider status label.
    pub status: String,
}
impl ProviderAdAccount {
    /// Node JSON shape.
    pub fn to_json(&self) -> Value {
        json!({
            "providerAccountId": self.provider_account_id, "name": self.name,
            "currency": self.currency, "timezone": self.timezone,
            "status": self.status,
        })
    }
}
fn as_id(v: Option<&Value>) -> Option<String> {
    match v {
        Some(Value::String(x)) => Some(x.clone()),
        Some(Value::Number(n)) => Some(n.to_string()),
        _ => None,
    }
}
/// Meta token response -> (access_token, expires_in).
pub fn parse_meta_token(body: &Value) -> Option<(String, Option<i64>)> {
    Some((
        body.get("access_token")?.as_str()?.to_string(),
        body.get("expires_in").and_then(Value::as_i64),
    ))
}
/// Google token response (refresh token mandatory, Node).
pub fn parse_google_token(
    body: &Value,
    login_customer_id: Option<String>,
) -> Result<TokenSet, OAuthError> {
    let access = body
        .get("access_token")
        .and_then(Value::as_str)
        .ok_or_else(|| err("Google did not return an access token.", false))?;
    let refresh = body.get("refresh_token").and_then(Value::as_str).ok_or_else(|| {
        err(
            "Google did not return a refresh token. Remove EcoMate from your Google account permissions and connect again.",
            true,
        )
    })?;
    Ok(TokenSet {
        access_token: access.into(),
        refresh_token: Some(refresh.into()),
        expires_in: Some(
            body.get("expires_in")
                .and_then(Value::as_i64)
                .unwrap_or(3600),
        ),
        provider_user_id: body
            .get("id_token")
            .and_then(Value::as_str)
            .and_then(id_token_sub),
        provider_business_id: login_customer_id,
        token_type: "oauth-google".into(),
        advertiser_ids: vec![],
    })
}
/// Decode (not verify) id_token `sub` — label only, Node parity.
pub fn id_token_sub(id_token: &str) -> Option<String> {
    let payload = id_token.split('.').nth(1)?;
    let raw = URL_SAFE_NO_PAD.decode(payload).ok()?;
    let v: Value = serde_json::from_slice(&raw).ok()?;
    v.get("sub").and_then(Value::as_str).map(str::to_string)
}
/// TikTok token response (`code !== 0` = failure).
pub fn parse_tiktok_token(body: &Value) -> Result<TokenSet, OAuthError> {
    let data = body.get("data").cloned().unwrap_or(Value::Null);
    if body.get("code").and_then(Value::as_i64) != Some(0)
        || data.get("access_token").and_then(Value::as_str).is_none()
    {
        return Err(err(
            body.get("message")
                .and_then(Value::as_str)
                .unwrap_or("TikTok did not return an access token."),
            true,
        ));
    }
    Ok(TokenSet {
        access_token: data["access_token"].as_str().unwrap_or_default().into(),
        refresh_token: s(data.get("refresh_token")),
        expires_in: data.get("expires_in").and_then(Value::as_i64),
        provider_user_id: None,
        provider_business_id: None,
        token_type: "oauth-tiktok-long-term".into(),
        advertiser_ids: data
            .get("advertiser_ids")
            .and_then(Value::as_array)
            .map(|a| a.iter().filter_map(|x| as_id(Some(x))).collect())
            .unwrap_or_default(),
    })
}
/// Meta `/me/adaccounts` page -> accounts + paging.next.
pub fn parse_meta_accounts(body: &Value) -> (Vec<ProviderAdAccount>, Option<String>) {
    let out = body
        .get("data")
        .and_then(Value::as_array)
        .map(|rows| {
            rows.iter()
                .filter_map(|a| {
                    let id = as_id(a.get("id"))?;
                    Some(ProviderAdAccount {
                        name: s(a.get("name")).unwrap_or_else(|| id.clone()),
                        provider_account_id: id,
                        currency: s(a.get("currency")),
                        timezone: s(a.get("timezone_name")),
                        status: match a.get("account_status") {
                            Some(Value::Number(n)) if n.as_i64() == Some(1) => "ACTIVE".into(),
                            Some(v) => as_id(Some(v)).unwrap_or_else(|| "UNKNOWN".into()),
                            None => "UNKNOWN".into(),
                        },
                    })
                })
                .collect()
        })
        .unwrap_or_default();
    (out, s(body.pointer("/paging/next")))
}
/// Google searchStream customer row -> account.
pub fn parse_google_customer(body: &Value, customer_id: &str) -> Option<ProviderAdAccount> {
    let rows = if body.is_array() { body.get(0)? } else { body };
    let c = rows.pointer("/results/0/customer")?;
    Some(ProviderAdAccount {
        provider_account_id: as_id(c.get("id")).unwrap_or_else(|| customer_id.into()),
        name: s(c.get("descriptiveName")).unwrap_or_else(|| format!("Google Ads {customer_id}")),
        currency: s(c.get("currencyCode")),
        timezone: s(c.get("timeZone")),
        status: s(c.get("status")).unwrap_or_else(|| "UNKNOWN".into()),
    })
}
/// TikTok advertiser/info list -> accounts.
pub fn parse_tiktok_accounts(body: &Value) -> Result<Vec<ProviderAdAccount>, OAuthError> {
    if body.get("code").and_then(Value::as_i64) != Some(0) {
        return Err(err(
            body.get("message")
                .and_then(Value::as_str)
                .unwrap_or("TikTok advertiser lookup failed."),
            false,
        ));
    }
    Ok(body
        .pointer("/data/list")
        .and_then(Value::as_array)
        .map(|rows| {
            rows.iter()
                .filter_map(|a| {
                    let id = as_id(a.get("advertiser_id"))?;
                    Some(ProviderAdAccount {
                        name: s(a.get("name")).unwrap_or_else(|| id.clone()),
                        provider_account_id: id,
                        currency: s(a.get("currency")),
                        timezone: s(a.get("timezone")),
                        status: as_id(a.get("status")).unwrap_or_else(|| "UNKNOWN".into()),
                    })
                })
                .collect()
        })
        .unwrap_or_default())
}

/// HTTP legs (15s timeout, Node REQUEST_TIMEOUT_MS class).
#[derive(Clone)]
pub struct MarketingHttp {
    client: reqwest::Client,
}
impl Default for MarketingHttp {
    fn default() -> Self {
        Self::new()
    }
}
impl MarketingHttp {
    /// Build client.
    pub fn new() -> Self {
        Self {
            client: reqwest::Client::builder()
                .timeout(Duration::from_secs(15))
                .build()
                .unwrap_or_default(),
        }
    }
    async fn fetch_json(
        &self,
        method: reqwest::Method,
        url: String,
        headers: &[(&str, String)],
        form: Option<Vec<(&str, String)>>,
        json_body: Option<Value>,
    ) -> Result<Value, OAuthError> {
        let mut req = self.client.request(method, &url);
        for (k, v) in headers {
            req = req.header(*k, v);
        }
        if let Some(f) = form {
            // reqwest `form` feature is off workspace-wide: encode manually.
            let body = f
                .iter()
                .map(|(k, v)| format!("{k}={}", urlenc(v)))
                .collect::<Vec<_>>()
                .join("&");
            req = req
                .header("content-type", "application/x-www-form-urlencoded")
                .body(body);
        }
        if let Some(b) = json_body {
            req = req.json(&b);
        }
        let res = req.send().await.map_err(|e| {
            err(
                if e.is_timeout() {
                    "Provider request timed out. Please try again."
                } else {
                    "Could not reach the provider. Please try again."
                },
                false,
            )
        })?;
        let status = res.status().as_u16();
        let body: Value = res.json().await.unwrap_or(Value::Null);
        if !(200..300).contains(&status) {
            return Err(provider_error_body(status, &body));
        }
        Ok(body)
    }
    /// Console apps fetch (Node MarketingOAuthAppsClient.fetchUncached):
    /// unconfigured/unreachable -> (empty, fetched=false), fail closed.
    pub async fn fetch_apps(&self, base: &str, secret: &str) -> (OAuthApps, bool) {
        let base = crate::seams::normalize_platform_base(base);
        let base = base.as_str();
        if base.is_empty() || secret.is_empty() {
            return (OAuthApps::default(), false);
        }
        let res = self
            .client
            .get(format!(
                "{base}/internal/settings/marketing-attribution-apps"
            ))
            .header("x-platform-service-token", secret)
            .timeout(Duration::from_secs(5))
            .send()
            .await;
        match res {
            Ok(r) if r.status().is_success() => {
                let body: Value = r.json().await.unwrap_or(Value::Null);
                (parse_apps(&body), true)
            }
            _ => (OAuthApps::default(), false),
        }
    }
    async fn meta_token_call(
        &self,
        apps: &OAuthApps,
        form: Vec<(&str, String)>,
    ) -> Result<Value, OAuthError> {
        // POST form body instead of Node's query string: client_secret
        // and code stay out of URLs/logs; Graph accepts both.
        self.fetch_json(
            reqwest::Method::POST,
            format!(
                "https://graph.facebook.com/{}/oauth/access_token",
                meta_graph_version(apps)
            ),
            &[],
            Some(form),
            None,
        )
        .await
    }
    /// Node `exchangeCode` for all three providers.
    pub async fn exchange_code(
        &self,
        provider: &str,
        apps: &OAuthApps,
        code: &str,
        redirect_uri: &str,
    ) -> Result<TokenSet, OAuthError> {
        match provider {
            "facebook" => {
                let short = self
                    .meta_token_call(
                        apps,
                        vec![
                            ("client_id", apps.fb_app_id.clone().unwrap_or_default()),
                            (
                                "client_secret",
                                apps.fb_app_secret.clone().unwrap_or_default(),
                            ),
                            ("redirect_uri", redirect_uri.into()),
                            ("code", code.into()),
                        ],
                    )
                    .await?;
                let (mut access, mut expires) = parse_meta_token(&short)
                    .ok_or_else(|| err("Meta did not return an access token.", false))?;
                // Long-lived exchange; failure keeps the original (Node).
                if let Ok(long) = self
                    .meta_token_call(
                        apps,
                        vec![
                            ("grant_type", "fb_exchange_token".into()),
                            ("client_id", apps.fb_app_id.clone().unwrap_or_default()),
                            (
                                "client_secret",
                                apps.fb_app_secret.clone().unwrap_or_default(),
                            ),
                            ("fb_exchange_token", access.clone()),
                        ],
                    )
                    .await
                    && let Some((a, e)) = parse_meta_token(&long)
                {
                    access = a;
                    expires = e;
                }
                let me = self
                    .fetch_json(
                        reqwest::Method::GET,
                        format!(
                            "https://graph.facebook.com/{}/me?fields=id,name",
                            meta_graph_version(apps)
                        ),
                        &[("Authorization", format!("Bearer {access}"))],
                        None,
                        None,
                    )
                    .await
                    .ok();
                Ok(TokenSet {
                    access_token: access,
                    refresh_token: None,
                    expires_in: expires,
                    provider_user_id: me.as_ref().and_then(|m| as_id(m.get("id"))),
                    provider_business_id: None,
                    token_type: if apps.fb_config_id.is_some() {
                        "oauth-meta-business".into()
                    } else {
                        "oauth-meta-long-lived".into()
                    },
                    advertiser_ids: vec![],
                })
            }
            "google_ads" => {
                let body = self
                    .fetch_json(
                        reqwest::Method::POST,
                        "https://oauth2.googleapis.com/token".into(),
                        &[],
                        Some(vec![
                            ("code", code.into()),
                            ("client_id", apps.gg_client_id.clone().unwrap_or_default()),
                            (
                                "client_secret",
                                apps.gg_client_secret.clone().unwrap_or_default(),
                            ),
                            ("redirect_uri", redirect_uri.into()),
                            ("grant_type", "authorization_code".into()),
                        ]),
                        None,
                    )
                    .await?;
                parse_google_token(&body, apps.gg_login_customer_id.clone())
            }
            _ => {
                let body = self
                    .fetch_json(
                        reqwest::Method::POST,
                        "https://business-api.tiktok.com/open_api/v1.3/oauth2/access_token/".into(),
                        &[],
                        None,
                        Some(json!({
                            "app_id": apps.tt_app_id.clone().unwrap_or_default(),
                            "secret": apps.tt_secret.clone().unwrap_or_default(),
                            "auth_code": code,
                        })),
                    )
                    .await?;
                parse_tiktok_token(&body)
            }
        }
    }
    /// Node `listProviderAdAccounts` for all three providers.
    pub async fn list_ad_accounts(
        &self,
        provider: &str,
        apps: &OAuthApps,
        access_token: &str,
        advertiser_ids: &[String],
    ) -> Result<Vec<ProviderAdAccount>, OAuthError> {
        match provider {
            "facebook" => {
                let mut out = vec![];
                let mut url = Some(format!(
                    "https://graph.facebook.com/{}/me/adaccounts?fields=id,name,currency,timezone_name,account_status&limit=250",
                    meta_graph_version(apps)
                ));
                while let Some(u) = url {
                    let body = self
                        .fetch_json(
                            reqwest::Method::GET,
                            u,
                            &[("Authorization", format!("Bearer {access_token}"))],
                            None,
                            None,
                        )
                        .await?;
                    let (rows, next) = parse_meta_accounts(&body);
                    out.extend(rows);
                    url = next;
                }
                Ok(out)
            }
            "google_ads" => {
                let v = google_ads_version(apps);
                let headers = [
                    ("Authorization", format!("Bearer {access_token}")),
                    (
                        "developer-token",
                        apps.gg_developer_token.clone().unwrap_or_default(),
                    ),
                ];
                let listed = self
                    .fetch_json(
                        reqwest::Method::GET,
                        format!(
                            "https://googleads.googleapis.com/{v}/customers:listAccessibleCustomers"
                        ),
                        &headers,
                        None,
                        None,
                    )
                    .await?;
                let mut out = vec![];
                for rn in listed
                    .get("resourceNames")
                    .and_then(Value::as_array)
                    .cloned()
                    .unwrap_or_default()
                {
                    let Some(cid) = rn
                        .as_str()
                        .map(|x| x.trim_start_matches("customers/").to_string())
                    else {
                        continue;
                    };
                    let login = apps
                        .gg_login_customer_id
                        .clone()
                        .unwrap_or_else(|| cid.clone());
                    let mut h = headers.to_vec();
                    h.push(("login-customer-id", login));
                    // One inaccessible customer must not sink the list.
                    if let Ok(rows) = self
                        .fetch_json(
                            reqwest::Method::POST,
                            format!(
                                "https://googleads.googleapis.com/{v}/customers/{cid}/googleAds:searchStream"
                            ),
                            &h,
                            None,
                            Some(json!({"query": "SELECT customer.id, customer.descriptive_name, customer.currency_code, customer.time_zone, customer.status, customer.manager FROM customer"})),
                        )
                        .await
                        && let Some(acc) = parse_google_customer(&rows, &cid)
                    {
                        out.push(acc);
                    }
                }
                Ok(out)
            }
            _ => {
                let mut ids: Vec<String> = advertiser_ids.to_vec();
                if ids.is_empty() {
                    // Node query shape (endpoint requires app_id/secret/token).
                    let url = format!(
                        "https://business-api.tiktok.com/open_api/v1.3/oauth2/advertiser/get/?app_id={}&secret={}&access_token={}",
                        urlenc(apps.tt_app_id.as_deref().unwrap_or("")),
                        urlenc(apps.tt_secret.as_deref().unwrap_or("")),
                        urlenc(access_token),
                    );
                    let listed = self
                        .fetch_json(reqwest::Method::GET, url, &[], None, None)
                        .await?;
                    if listed.get("code").and_then(Value::as_i64) != Some(0) {
                        return Err(err(
                            listed
                                .get("message")
                                .and_then(Value::as_str)
                                .unwrap_or("TikTok advertiser lookup failed."),
                            false,
                        ));
                    }
                    ids = listed
                        .pointer("/data/list")
                        .and_then(Value::as_array)
                        .map(|a| {
                            a.iter()
                                .filter_map(|x| as_id(x.get("advertiser_id")))
                                .collect()
                        })
                        .unwrap_or_default();
                }
                if ids.is_empty() {
                    return Ok(vec![]);
                }
                let url = format!(
                    "https://business-api.tiktok.com/open_api/v1.3/advertiser/info/?advertiser_ids={}",
                    urlenc(&serde_json::to_string(&ids).unwrap_or_default())
                );
                let body = self
                    .fetch_json(
                        reqwest::Method::GET,
                        url,
                        &[("Access-Token", access_token.into())],
                        None,
                        None,
                    )
                    .await?;
                parse_tiktok_accounts(&body)
            }
        }
    }
    /// Node `refreshProviderToken`; None = non-expiring, keep stored.
    pub async fn refresh_token(
        &self,
        provider: &str,
        apps: &OAuthApps,
        access_token: &str,
        refresh_token: Option<&str>,
    ) -> Result<Option<TokenSet>, OAuthError> {
        match provider {
            "facebook" => {
                let body = self
                    .meta_token_call(
                        apps,
                        vec![
                            ("grant_type", "fb_exchange_token".into()),
                            ("client_id", apps.fb_app_id.clone().unwrap_or_default()),
                            (
                                "client_secret",
                                apps.fb_app_secret.clone().unwrap_or_default(),
                            ),
                            ("fb_exchange_token", access_token.into()),
                        ],
                    )
                    .await?;
                Ok(parse_meta_token(&body).map(|(a, e)| TokenSet {
                    access_token: a,
                    expires_in: e,
                    ..TokenSet::default()
                }))
            }
            "google_ads" => {
                let Some(refresh) = refresh_token else {
                    return Err(err(
                        "Google connection has no refresh token. Reconnect the account.",
                        true,
                    ));
                };
                let body = self
                    .fetch_json(
                        reqwest::Method::POST,
                        "https://oauth2.googleapis.com/token".into(),
                        &[],
                        Some(vec![
                            ("refresh_token", refresh.into()),
                            ("client_id", apps.gg_client_id.clone().unwrap_or_default()),
                            (
                                "client_secret",
                                apps.gg_client_secret.clone().unwrap_or_default(),
                            ),
                            ("grant_type", "refresh_token".into()),
                        ]),
                        None,
                    )
                    .await?;
                Ok(body
                    .get("access_token")
                    .and_then(Value::as_str)
                    .map(|a| TokenSet {
                        access_token: a.into(),
                        refresh_token: Some(
                            s(body.get("refresh_token")).unwrap_or_else(|| refresh.into()),
                        ),
                        expires_in: Some(
                            body.get("expires_in")
                                .and_then(Value::as_i64)
                                .unwrap_or(3600),
                        ),
                        ..TokenSet::default()
                    }))
            }
            _ => {
                let Some(refresh) = refresh_token else {
                    return Ok(None);
                };
                let body = self
                    .fetch_json(
                        reqwest::Method::POST,
                        "https://business-api.tiktok.com/open_api/v1.3/oauth2/refresh_token/"
                            .into(),
                        &[],
                        None,
                        Some(json!({
                            "app_id": apps.tt_app_id.clone().unwrap_or_default(),
                            "secret": apps.tt_secret.clone().unwrap_or_default(),
                            "refresh_token": refresh,
                        })),
                    )
                    .await?;
                let data = body.get("data").cloned().unwrap_or(Value::Null);
                if body.get("code").and_then(Value::as_i64) != Some(0)
                    || data.get("access_token").and_then(Value::as_str).is_none()
                {
                    return Err(err(
                        body.get("message")
                            .and_then(Value::as_str)
                            .unwrap_or("TikTok token refresh failed."),
                        true,
                    ));
                }
                Ok(Some(TokenSet {
                    access_token: data["access_token"].as_str().unwrap_or_default().into(),
                    refresh_token: Some(
                        s(data.get("refresh_token")).unwrap_or_else(|| refresh.into()),
                    ),
                    expires_in: data.get("expires_in").and_then(Value::as_i64),
                    ..TokenSet::default()
                }))
            }
        }
    }
    /// Node `revokeProviderToken`: best-effort, never throws.
    pub async fn revoke_token(&self, provider: &str, apps: &OAuthApps, access_token: &str) -> bool {
        let r = match provider {
            "facebook" => self
                .fetch_json(
                    reqwest::Method::DELETE,
                    format!(
                        "https://graph.facebook.com/{}/me/permissions",
                        meta_graph_version(apps)
                    ),
                    &[("Authorization", format!("Bearer {access_token}"))],
                    None,
                    None,
                )
                .await
                .map(|_| ()),
            "google_ads" => self
                .fetch_json(
                    reqwest::Method::POST,
                    "https://oauth2.googleapis.com/revoke".into(),
                    &[],
                    Some(vec![("token", access_token.into())]),
                    None,
                )
                .await
                .map(|_| ()),
            _ => self
                .fetch_json(
                    reqwest::Method::POST,
                    "https://business-api.tiktok.com/open_api/v1.3/oauth2/revoke_token/".into(),
                    &[],
                    None,
                    Some(json!({
                        "app_id": apps.tt_app_id.clone().unwrap_or_default(),
                        "secret": apps.tt_secret.clone().unwrap_or_default(),
                        "access_token": access_token,
                    })),
                )
                .await
                .and_then(|b| {
                    if b.get("code").and_then(Value::as_i64) == Some(0) {
                        Ok(())
                    } else {
                        Err(err("revoke failed", false))
                    }
                }),
        };
        r.is_ok()
    }
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used)]
mod tests {
    use super::*;
    fn apps() -> OAuthApps {
        parse_apps(&json!({
            "stored": true,
            "meta": {"enabled": true, "appId": "111", "appSecret": "s1"},
            "google": {"enabled": true, "clientId": "g1", "clientSecret": "s2",
                       "developerToken": "d1", "loginCustomerId": "123-456"},
            "tiktok": {"enabled": true, "appId": "t1", "secret": "s3"}
        }))
    }
    #[test]
    fn parse_and_configured() {
        let a = apps();
        assert!(provider_configured(&a, "facebook"));
        assert!(provider_configured(&a, "google_ads"));
        assert!(provider_configured(&a, "tiktok"));
        assert_eq!(a.gg_login_customer_id.as_deref(), Some("123456"));
        assert!(!format!("{a:?}").contains("s1"));
        let empty = parse_apps(&json!(null));
        assert!(!provider_configured(&empty, "facebook"));
        assert_eq!(
            availability(&empty),
            json!([{"provider":"facebook","configured":false},
                   {"provider":"google_ads","configured":false},
                   {"provider":"tiktok","configured":false}])
        );
        // TikTok http authUrl = unconfigured (Node).
        let bad = parse_apps(&json!({"tiktok": {"enabled": true, "appId": "t",
            "secret": "s", "authUrl": "http://x.example/auth"}}));
        assert!(!provider_configured(&bad, "tiktok"));
        assert_eq!(meta_graph_version(&a), "v23.0");
        assert_eq!(google_ads_version(&a), "v21");
    }
    #[test]
    fn authorize_urls() {
        let a = apps();
        let u = build_authorize_url("facebook", &a, "https://api.example/cb", "st");
        assert!(u.starts_with("https://www.facebook.com/v23.0/dialog/oauth?client_id=111&"));
        assert!(u.contains("scope=ads_read%2Cads_management"));
        let mut a2 = apps();
        a2.fb_config_id = Some("cfg".into());
        let u = build_authorize_url("facebook", &a2, "https://api.example/cb", "st");
        assert!(u.contains("config_id=cfg") && !u.contains("scope="));
        let u = build_authorize_url("google_ads", &a, "https://api.example/cb", "st");
        assert!(u.contains("access_type=offline") && u.contains("prompt=consent"));
        assert!(u.contains("adwords%20openid"));
        let u = build_authorize_url("tiktok", &a, "https://api.example/cb", "st");
        assert_eq!(
            u,
            "https://business-api.tiktok.com/portal/auth?app_id=t1&state=st&redirect_uri=https%3A%2F%2Fapi.example%2Fcb"
        );
    }
    #[test]
    fn state_roundtrip_and_tamper() {
        let st = OAuthState {
            provider: "facebook".into(),
            tenant_id: "t-1".into(),
            user_id: "u-1".into(),
            reconnect_connection_id: None,
            return_to: Some("https://admin.example/marketing".into()),
        };
        let tok = sign_state(&st, "sekret", "n-1", 1_000).unwrap();
        assert_eq!(verify_state(&tok, "sekret", 2_000), Some(st));
        assert!(verify_state(&tok, "wrong", 2_000).is_none());
        assert!(verify_state(&tok, "sekret", 1_000 + STATE_TTL_MS).is_none());
        assert!(verify_state("garbage", "sekret", 0).is_none());
        assert!(is_safe_return_to("https://x.example/a"));
        assert!(is_safe_return_to("http://localhost:3000/a"));
        assert!(!is_safe_return_to("http://evil.example/a"));
        assert!(!is_safe_return_to("https://user:pass@x.example/a"));
    }
    #[test]
    fn token_and_account_parsers() {
        assert_eq!(
            parse_meta_token(&json!({"access_token": "a", "expires_in": 60})),
            Some(("a".into(), Some(60)))
        );
        // id_token payload {"sub":"u9"}
        let payload = URL_SAFE_NO_PAD.encode(br#"{"sub":"u9"}"#);
        let g = parse_google_token(
            &json!({"access_token": "a", "refresh_token": "r",
                    "id_token": format!("h.{payload}.s")}),
            Some("123".into()),
        )
        .unwrap();
        assert_eq!(g.provider_user_id.as_deref(), Some("u9"));
        assert_eq!(g.expires_in, Some(3600));
        assert!(
            parse_google_token(&json!({"access_token": "a"}), None)
                .unwrap_err()
                .reconnect_required
        );
        let t = parse_tiktok_token(&json!({"code": 0, "data": {
            "access_token": "a", "advertiser_ids": [42, "43"]}}))
        .unwrap();
        assert_eq!(t.advertiser_ids, vec!["42", "43"]);
        assert!(parse_tiktok_token(&json!({"code": 1, "message": "no"})).is_err());
        let (rows, next) = parse_meta_accounts(&json!({"data": [
            {"id": "act_1", "name": "A", "currency": "BDT",
             "timezone_name": "Asia/Dhaka", "account_status": 1},
            {"id": "act_2", "account_status": 2}],
            "paging": {"next": "https://next"}}));
        assert_eq!(rows[0].status, "ACTIVE");
        assert_eq!(rows[1].status, "2");
        assert_eq!(rows[1].name, "act_2");
        assert_eq!(next.as_deref(), Some("https://next"));
        let c = parse_google_customer(
            &json!([{"results": [{"customer": {"id": "9", "currencyCode": "BDT",
                "status": "ENABLED"}}]}]),
            "9",
        )
        .unwrap();
        assert_eq!(c.name, "Google Ads 9");
        let rows = parse_tiktok_accounts(&json!({"code": 0, "data": {"list": [
            {"advertiser_id": 7, "name": "T", "currency": "BDT", "status": "STATUS_ENABLE"}]}}))
        .unwrap();
        assert_eq!(rows[0].provider_account_id, "7");
        let e = provider_error_body(400, &json!({"error": {"code": 190, "message": "expired"}}));
        assert!(e.reconnect_required);
    }
}
