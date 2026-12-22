//! Social provider definitions + HTTP client seam (wave 17;
//! account calls wave 27 in `oauth_account_http`).
//! Evidence: `@better-auth/core@1.7.30` dist social-providers +
//! oauth2 create-authorization-url/validate/token-endpoint-auth.
//! EcoMate sets only clientId/clientSecret per provider, so BA
//! defaults apply. Secrets are never logged.

use std::time::Duration;

use base64::Engine as _;
use base64::engine::general_purpose::URL_SAFE_NO_PAD as BASE64URL_NOPAD;
use serde_json::Value;
use time::{Duration as TimeDuration, OffsetDateTime};

use crate::config::ProviderCreds;
use crate::formats::pkce_s256_challenge;
use crate::repo_oauth::AccountTokens;

/// Providers EcoMate configures (social-handoff SOCIAL_PROVIDERS).
pub const SOCIAL_PROVIDERS: [&str; 3] = ["google", "github", "facebook"];

/// Static provider endpoints/scopes (BA dist, defaults).
pub struct ProviderDef {
    /// Provider id.
    pub id: &'static str,
    /// Authorization endpoint.
    pub authorization_endpoint: &'static str,
    /// Token endpoint.
    pub token_endpoint: &'static str,
    /// Default scopes.
    pub default_scopes: &'static [&'static str],
    /// Whether BA passes the PKCE verifier for this provider.
    pub pkce: bool,
}

/// Provider definition by id.
pub fn provider_def(id: &str) -> Option<ProviderDef> {
    match id {
        "google" => Some(ProviderDef {
            id: "google",
            authorization_endpoint: "https://accounts.google.com/o/oauth2/v2/auth",
            token_endpoint: "https://oauth2.googleapis.com/token",
            default_scopes: &["email", "profile", "openid"],
            pkce: true,
        }),
        "facebook" => Some(ProviderDef {
            id: "facebook",
            authorization_endpoint: "https://www.facebook.com/v24.0/dialog/oauth",
            token_endpoint: "https://graph.facebook.com/v24.0/oauth/access_token",
            default_scopes: &["email", "public_profile"],
            // BA facebook createAuthorizationURL does not forward
            // codeVerifier — no PKCE challenge on the wire.
            pkce: false,
        }),
        "github" => Some(ProviderDef {
            id: "github",
            authorization_endpoint: "https://github.com/login/oauth/authorize",
            token_endpoint: "https://github.com/login/oauth/access_token",
            default_scopes: &["read:user", "user:email"],
            pkce: true,
        }),
        _ => None,
    }
}

/// Percent-encode one query/form component (URLSearchParams shape).
pub fn form_encode(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    for b in s.bytes() {
        match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'*' | b'-' | b'.' | b'_' => {
                out.push(b as char)
            }
            b' ' => out.push('+'),
            _ => out.push_str(&format!("%{b:02X}")),
        }
    }
    out
}

fn query_string(pairs: &[(&str, String)]) -> String {
    pairs
        .iter()
        .map(|(k, v)| format!("{}={}", form_encode(k), form_encode(v)))
        .collect::<Vec<_>>()
        .join("&")
}

/// Reserved authorization params additionalParams may not override.
const RESERVED: [&str; 8] = [
    "state",
    "client_id",
    "redirect_uri",
    "response_type",
    "code_challenge",
    "code_challenge_method",
    "nonce",
    "scope",
];

/// Build the provider authorization URL exactly as BA does
/// (param order + reserved-param drop per BA dist).
#[allow(clippy::too_many_arguments)]
pub fn authorization_url(
    def: &ProviderDef,
    creds: &ProviderCreds,
    state: &str,
    code_verifier: &str,
    redirect_uri: &str,
    scopes: Option<&[String]>,
    login_hint: Option<&str>,
    additional_params: &[(String, String)],
) -> String {
    let mut all_scopes: Vec<String> = def.default_scopes.iter().map(|s| s.to_string()).collect();
    if let Some(extra) = scopes {
        all_scopes.extend(extra.iter().cloned());
    }
    let mut pairs: Vec<(&str, String)> = vec![
        ("response_type", "code".to_string()),
        ("client_id", creds.client_id.clone()),
        ("state", state.to_string()),
    ];
    if !all_scopes.is_empty() {
        pairs.push(("scope", all_scopes.join(" ")));
    }
    pairs.push(("redirect_uri", redirect_uri.to_string()));
    if let Some(hint) = login_hint.filter(|h| !h.is_empty()) {
        pairs.push(("login_hint", hint.to_string()));
    }
    if def.pkce {
        pairs.push(("code_challenge_method", "S256".to_string()));
        pairs.push(("code_challenge", pkce_s256_challenge(code_verifier)));
    }
    if def.id == "google" {
        pairs.push(("include_granted_scopes", "true".to_string()));
    }
    let mut owned: Vec<(String, String)> = Vec::new();
    for (k, v) in additional_params {
        if RESERVED.contains(&k.as_str()) {
            continue;
        }
        owned.push((k.clone(), v.clone()));
    }
    let mut qs = query_string(&pairs);
    for (k, v) in &owned {
        qs.push('&');
        qs.push_str(&form_encode(k));
        qs.push('=');
        qs.push_str(&form_encode(v));
    }
    format!("{}?{qs}", def.authorization_endpoint)
}

/// Provider user info (BA getUserInfo normalized shape).
#[derive(Debug, Clone)]
pub struct ProviderUser {
    /// Provider subject (accountId): google sub, facebook id,
    /// github numeric id as string.
    pub subject: String,
    /// Display name (may be empty).
    pub name: String,
    /// Email, when the provider asserts one.
    pub email: Option<String>,
    /// Provider-asserted email verification.
    pub email_verified: bool,
    /// Avatar URL.
    pub image: Option<String>,
}

/// Token exchange + userinfo seam. The default implementation talks
/// to the real providers; tests inject a fake (no live calls).
#[async_trait::async_trait]
pub trait OAuthProviderClient: Send + Sync {
    /// Exchange an authorization code for tokens.
    async fn exchange_code(
        &self,
        def: &ProviderDef,
        creds: &ProviderCreds,
        code: &str,
        code_verifier: &str,
        redirect_uri: &str,
    ) -> Result<AccountTokens, String>;

    /// Resolve the provider user from exchanged tokens.
    async fn user_info(
        &self,
        def: &ProviderDef,
        creds: &ProviderCreds,
        tokens: &AccountTokens,
    ) -> Result<Option<ProviderUser>, String>;

    /// Verify a Google ID token (sign-in/social idToken branch):
    /// RS256 signature against Google JWKS + iss/aud/exp/max-age.
    async fn verify_google_id_token(
        &self,
        creds: &ProviderCreds,
        token: &str,
        nonce: Option<&str>,
    ) -> Result<Option<ProviderUser>, String>;

    /// Refresh an access token (BA `provider.refreshAccessToken`;
    /// all EcoMate providers support it). Never log tokens.
    async fn refresh_access_token(
        &self,
        def: &ProviderDef,
        creds: &ProviderCreds,
        refresh_token: &str,
    ) -> Result<AccountTokens, String>;

    /// Raw BA `getUserInfo` `{user, data}` for /account-info.
    async fn account_info(
        &self,
        def: &ProviderDef,
        creds: &ProviderCreds,
        tokens: &AccountTokens,
    ) -> Result<Option<Value>, String>;
}

/// Real provider HTTP client (reqwest, rustls, no redirects —
/// BA fetchRefusingRedirects parity, 10 s timeout).
pub struct HttpOAuthProviderClient {
    client: reqwest::Client,
}

impl Default for HttpOAuthProviderClient {
    fn default() -> Self {
        Self::new()
    }
}

impl HttpOAuthProviderClient {
    /// New client; falls back to a default client on builder error.
    pub fn new() -> Self {
        let client = reqwest::Client::builder()
            .timeout(Duration::from_secs(10))
            .redirect(reqwest::redirect::Policy::none())
            .build()
            .unwrap_or_default();
        Self { client }
    }

    async fn get_json(&self, url: &str, bearer: Option<&str>) -> Result<Value, String> {
        let mut req = self
            .client
            .get(url)
            .header("accept", "application/json")
            .header("user-agent", "better-auth");
        if let Some(token) = bearer {
            req = req.header("authorization", format!("Bearer {token}"));
        }
        let res = req
            .send()
            .await
            .map_err(|_| "provider request failed".to_string())?;
        if !res.status().is_success() {
            return Err(format!("provider status {}", res.status().as_u16()));
        }
        res.json()
            .await
            .map_err(|_| "provider bad json".to_string())
    }
}

pub(crate) fn tokens_from_json(data: &Value, now: OffsetDateTime) -> AccountTokens {
    let expires = |key: &str| {
        data.get(key)
            .and_then(Value::as_i64)
            .map(|secs| now + TimeDuration::seconds(secs))
    };
    AccountTokens {
        access_token: data
            .get("access_token")
            .and_then(Value::as_str)
            .map(str::to_string),
        refresh_token: data
            .get("refresh_token")
            .and_then(Value::as_str)
            .map(str::to_string),
        id_token: data
            .get("id_token")
            .and_then(Value::as_str)
            .map(str::to_string),
        access_token_expires_at: expires("expires_in"),
        refresh_token_expires_at: expires("refresh_token_expires_in"),
        scope: data.get("scope").and_then(Value::as_str).map(|s| {
            // BA parseScopeField: space/comma separated → comma-joined.
            s.split([' ', ','])
                .filter(|p| !p.is_empty())
                .collect::<Vec<_>>()
                .join(",")
        }),
    }
}

/// Decode a JWT payload without verification (BA decodeJwt; only
/// used on tokens received directly from the provider token
/// endpoint over TLS, or after signature verification).
pub fn decode_jwt_claims(token: &str) -> Option<Value> {
    let payload = token.split('.').nth(1)?;
    let bytes = BASE64URL_NOPAD.decode(payload).ok()?;
    serde_json::from_slice(&bytes).ok()
}

fn google_user_from_claims(claims: &Value) -> Option<ProviderUser> {
    Some(ProviderUser {
        subject: claims.get("sub")?.as_str()?.to_string(),
        name: claims
            .get("name")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .to_string(),
        email: claims
            .get("email")
            .and_then(Value::as_str)
            .map(str::to_string),
        email_verified: claims
            .get("email_verified")
            .and_then(Value::as_bool)
            .unwrap_or(false),
        image: claims
            .get("picture")
            .and_then(Value::as_str)
            .map(str::to_string),
    })
}

#[async_trait::async_trait]
impl OAuthProviderClient for HttpOAuthProviderClient {
    async fn exchange_code(
        &self,
        def: &ProviderDef,
        creds: &ProviderCreds,
        code: &str,
        code_verifier: &str,
        redirect_uri: &str,
    ) -> Result<AccountTokens, String> {
        // BA authorizationCodeRequest + client_secret_post auth.
        let mut pairs: Vec<(&str, String)> = vec![
            ("grant_type", "authorization_code".to_string()),
            ("code", code.to_string()),
        ];
        if def.pkce {
            pairs.push(("code_verifier", code_verifier.to_string()));
        }
        pairs.push(("redirect_uri", redirect_uri.to_string()));
        pairs.push(("client_id", creds.client_id.clone()));
        pairs.push(("client_secret", creds.client_secret.clone()));
        let res = self
            .client
            .post(def.token_endpoint)
            .header("content-type", "application/x-www-form-urlencoded")
            .header("accept", "application/json")
            .body(query_string(&pairs))
            .send()
            .await
            .map_err(|_| "token exchange failed".to_string())?;
        if !res.status().is_success() {
            return Err(format!("token status {}", res.status().as_u16()));
        }
        let data: Value = res.json().await.map_err(|_| "token bad json".to_string())?;
        if data.get("error").is_some() {
            // Never log the body: it can echo request material.
            return Err("token exchange error".to_string());
        }
        Ok(tokens_from_json(&data, OffsetDateTime::now_utc()))
    }

    async fn user_info(
        &self,
        def: &ProviderDef,
        creds: &ProviderCreds,
        tokens: &AccountTokens,
    ) -> Result<Option<ProviderUser>, String> {
        match def.id {
            "google" => {
                let Some(id_token) = &tokens.id_token else {
                    return Ok(None);
                };
                let Some(claims) = decode_jwt_claims(id_token) else {
                    return Ok(None);
                };
                // BA decodes only; we additionally pin iss/aud/exp —
                // stricter, never weaker.
                let now = OffsetDateTime::now_utc().unix_timestamp();
                let iss_ok = matches!(
                    claims.get("iss").and_then(Value::as_str),
                    Some("https://accounts.google.com") | Some("accounts.google.com")
                );
                let aud_ok =
                    claims.get("aud").and_then(Value::as_str) == Some(creds.client_id.as_str());
                let exp_ok = claims
                    .get("exp")
                    .and_then(Value::as_i64)
                    .is_some_and(|exp| exp > now);
                if !iss_ok || !aud_ok || !exp_ok {
                    return Ok(None);
                }
                Ok(google_user_from_claims(&claims))
            }
            "facebook" => {
                let Some(access) = &tokens.access_token else {
                    return Ok(None);
                };
                // debug_token app-binding check (BA verifyFacebookAccessToken).
                let app_token = format!("{}|{}", creds.client_id, creds.client_secret);
                let debug_url = format!(
                    "https://graph.facebook.com/debug_token?{}",
                    query_string(&[("input_token", access.clone()), ("access_token", app_token),])
                );
                let debug = self.get_json(&debug_url, None).await?;
                let data = debug.get("data").cloned().unwrap_or(Value::Null);
                let valid = data.get("is_valid").and_then(Value::as_bool) == Some(true)
                    && data.get("app_id").and_then(Value::as_str) == Some(creds.client_id.as_str());
                let Some(token_user_id) = data
                    .get("user_id")
                    .and_then(Value::as_str)
                    .map(str::to_string)
                else {
                    return Ok(None);
                };
                if !valid {
                    return Ok(None);
                }
                let profile = self
                    .get_json(
                        "https://graph.facebook.com/me?fields=id,name,email,picture",
                        Some(access),
                    )
                    .await?;
                if profile.get("id").and_then(Value::as_str) != Some(token_user_id.as_str()) {
                    return Ok(None);
                }
                Ok(Some(ProviderUser {
                    subject: token_user_id,
                    name: profile
                        .get("name")
                        .and_then(Value::as_str)
                        .unwrap_or_default()
                        .to_string(),
                    email: profile
                        .get("email")
                        .and_then(Value::as_str)
                        .map(str::to_string),
                    // BA: profile.email_verified ?? false (Graph /me
                    // does not return it → false; linking then needs
                    // the account_not_linked path, Node parity).
                    email_verified: profile
                        .get("email_verified")
                        .and_then(Value::as_bool)
                        .unwrap_or(false),
                    image: profile
                        .pointer("/picture/data/url")
                        .and_then(Value::as_str)
                        .map(str::to_string),
                }))
            }
            "github" => {
                let Some(access) = &tokens.access_token else {
                    return Ok(None);
                };
                let profile = self
                    .get_json("https://api.github.com/user", Some(access))
                    .await?;
                let emails = self
                    .get_json("https://api.github.com/user/emails", Some(access))
                    .await
                    .unwrap_or(Value::Null);
                let email_list = emails.as_array().cloned().unwrap_or_default();
                let mut email = profile
                    .get("email")
                    .and_then(Value::as_str)
                    .map(str::to_string);
                if email.is_none() {
                    email = email_list
                        .iter()
                        .find(|e| e.get("primary").and_then(Value::as_bool) == Some(true))
                        .or_else(|| email_list.first())
                        .and_then(|e| e.get("email"))
                        .and_then(Value::as_str)
                        .map(str::to_string);
                }
                let email_verified = email_list
                    .iter()
                    .find(|e| e.get("email").and_then(Value::as_str) == email.as_deref())
                    .and_then(|e| e.get("verified"))
                    .and_then(Value::as_bool)
                    .unwrap_or(false);
                let subject = match profile.get("id") {
                    Some(Value::Number(n)) => n.to_string(),
                    Some(Value::String(s)) => s.clone(),
                    _ => return Ok(None),
                };
                Ok(Some(ProviderUser {
                    subject,
                    name: profile
                        .get("name")
                        .and_then(Value::as_str)
                        .filter(|s| !s.is_empty())
                        .or_else(|| profile.get("login").and_then(Value::as_str))
                        .unwrap_or_default()
                        .to_string(),
                    email,
                    email_verified,
                    image: profile
                        .get("avatar_url")
                        .and_then(Value::as_str)
                        .map(str::to_string),
                }))
            }
            _ => Ok(None),
        }
    }

    async fn verify_google_id_token(
        &self,
        creds: &ProviderCreds,
        token: &str,
        nonce: Option<&str>,
    ) -> Result<Option<ProviderUser>, String> {
        let Some(header) = token
            .split('.')
            .next()
            .and_then(|h| BASE64URL_NOPAD.decode(h).ok())
            .and_then(|b| serde_json::from_slice::<Value>(&b).ok())
        else {
            return Ok(None);
        };
        if header.get("alg").and_then(Value::as_str) != Some("RS256") {
            return Ok(None);
        }
        let Some(kid) = header.get("kid").and_then(Value::as_str) else {
            return Ok(None);
        };
        let jwks = self
            .get_json("https://www.googleapis.com/oauth2/v3/certs", None)
            .await?;
        let Some(jwk) = jwks.get("keys").and_then(Value::as_array).and_then(|keys| {
            keys.iter()
                .find(|k| k.get("kid").and_then(Value::as_str) == Some(kid))
                .cloned()
        }) else {
            return Ok(None);
        };
        let (Some(n), Some(e)) = (
            jwk.get("n").and_then(Value::as_str),
            jwk.get("e").and_then(Value::as_str),
        ) else {
            return Ok(None);
        };
        if !crate::oauth_rsa::verify_rs256(token, n, e) {
            return Ok(None);
        }
        let Some(claims) = decode_jwt_claims(token) else {
            return Ok(None);
        };
        let now = OffsetDateTime::now_utc().unix_timestamp();
        let iss_ok = matches!(
            claims.get("iss").and_then(Value::as_str),
            Some("https://accounts.google.com") | Some("accounts.google.com")
        );
        let aud_ok = claims.get("aud").and_then(Value::as_str) == Some(creds.client_id.as_str());
        let exp_ok = claims
            .get("exp")
            .and_then(Value::as_i64)
            .is_some_and(|exp| exp > now);
        // BA maxTokenAge 1h on iat.
        let iat_ok = claims
            .get("iat")
            .and_then(Value::as_i64)
            .is_some_and(|iat| now - iat <= 3600 && iat <= now + 60);
        let nonce_ok = nonce
            .map(|n| claims.get("nonce").and_then(Value::as_str) == Some(n))
            .unwrap_or(true);
        if !iss_ok || !aud_ok || !exp_ok || !iat_ok || !nonce_ok {
            return Ok(None);
        }
        Ok(google_user_from_claims(&claims))
    }

    async fn refresh_access_token(
        &self,
        def: &ProviderDef,
        creds: &ProviderCreds,
        refresh_token: &str,
    ) -> Result<AccountTokens, String> {
        crate::oauth_account_http::refresh_access_token(&self.client, def, creds, refresh_token)
            .await
    }

    async fn account_info(
        &self,
        def: &ProviderDef,
        creds: &ProviderCreds,
        tokens: &AccountTokens,
    ) -> Result<Option<Value>, String> {
        crate::oauth_account_http::account_info(&self.client, def, creds, tokens).await
    }
}
