//! Provider calls for the BA account endpoints (wave 27 lane A):
//! refresh-token grant + `getUserInfo` raw shape for account-info.
//!
//! Evidence: BA 1.7.30 / @better-auth/core 1.7.30 dist
//! `oauth2/refresh-access-token.mjs` (grant_type=refresh_token,
//! client_secret_post via token-endpoint-auth default, access_token
//! required) and `social-providers/{google,github,facebook}.mjs`
//! `getUserInfo` (`{user, data}`, undefined fields dropped by JSON).
//! All three EcoMate providers define `refreshAccessToken`.
//! Secrets/tokens travel only in POST bodies / Authorization
//! headers exactly as BA sends them and are never logged; error
//! strings carry status codes only, never response bodies.

use serde_json::{Map, Value, json};
use time::OffsetDateTime;

use crate::config::ProviderCreds;
use crate::oauth_provider::{ProviderDef, decode_jwt_claims, form_encode, tokens_from_json};
use crate::repo_oauth::AccountTokens;

fn query_string(pairs: &[(&str, String)]) -> String {
    pairs
        .iter()
        .map(|(k, v)| format!("{}={}", form_encode(k), form_encode(v)))
        .collect::<Vec<_>>()
        .join("&")
}

async fn get_json(
    client: &reqwest::Client,
    url: &str,
    bearer: Option<&str>,
) -> Result<Value, String> {
    let mut req = client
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

/// BA `provider.refreshAccessToken`: POST grant_type=refresh_token
/// with client_secret_post auth; a missing/empty `access_token`
/// in the response is an error (refresh-access-token.mjs).
pub async fn refresh_access_token(
    client: &reqwest::Client,
    def: &ProviderDef,
    creds: &ProviderCreds,
    refresh_token: &str,
) -> Result<AccountTokens, String> {
    let pairs: Vec<(&str, String)> = vec![
        ("grant_type", "refresh_token".to_string()),
        ("refresh_token", refresh_token.to_string()),
        ("client_id", creds.client_id.clone()),
        ("client_secret", creds.client_secret.clone()),
    ];
    let res = client
        .post(def.token_endpoint)
        .header("content-type", "application/x-www-form-urlencoded")
        .header("accept", "application/json")
        .body(query_string(&pairs))
        .send()
        .await
        .map_err(|_| "token refresh failed".to_string())?;
    if !res.status().is_success() {
        return Err(format!("token status {}", res.status().as_u16()));
    }
    let data: Value = res.json().await.map_err(|_| "token bad json".to_string())?;
    match data.get("access_token").and_then(Value::as_str) {
        Some(token) if !token.is_empty() => Ok(tokens_from_json(&data, OffsetDateTime::now_utc())),
        // Never log the body: it can echo request material.
        _ => Err("token refresh error".to_string()),
    }
}

/// Insert only present (non-null) fields — BA drops `undefined`
/// user fields from the JSON response.
fn user_json(fields: &[(&str, Option<Value>)]) -> Value {
    let mut map = Map::new();
    for (key, value) in fields {
        if let Some(value) = value {
            map.insert((*key).to_string(), value.clone());
        }
    }
    Value::Object(map)
}

fn claim_str(claims: &Value, key: &str) -> Option<Value> {
    claims.get(key).filter(|v| !v.is_null()).cloned()
}

/// BA `provider.getUserInfo(tokens)` raw `{user, data}` shape.
/// `Ok(None)` = BA returning null (account-info then 401
/// FAILED_TO_GET_USER_INFO). Google/Facebook-JWT branches decode
/// the id_token without verification, exactly as BA does — the
/// token came from our own account row / provider token endpoint.
pub async fn account_info(
    client: &reqwest::Client,
    def: &ProviderDef,
    creds: &ProviderCreds,
    tokens: &AccountTokens,
) -> Result<Option<Value>, String> {
    match def.id {
        "google" => {
            let Some(id_token) = &tokens.id_token else {
                return Ok(None);
            };
            let Some(claims) = decode_jwt_claims(id_token) else {
                return Ok(None);
            };
            Ok(Some(json!({
                "user": user_json(&[
                    ("name", claim_str(&claims, "name")),
                    ("email", claim_str(&claims, "email")),
                    ("image", claim_str(&claims, "picture")),
                    ("emailVerified", claim_str(&claims, "email_verified")),
                ]),
                "data": claims,
            })))
        }
        "facebook" => facebook_info(client, creds, tokens).await,
        "github" => github_info(client, tokens).await,
        _ => Ok(None),
    }
}

async fn facebook_info(
    client: &reqwest::Client,
    creds: &ProviderCreds,
    tokens: &AccountTokens,
) -> Result<Option<Value>, String> {
    if let Some(id_token) = &tokens.id_token
        && id_token.split('.').count() == 3
    {
        let Some(profile) = decode_jwt_claims(id_token) else {
            return Ok(None);
        };
        return Ok(Some(json!({
            "user": user_json(&[
                ("name", claim_str(&profile, "name")),
                ("email", claim_str(&profile, "email")),
                ("image", claim_str(&profile, "picture")),
                ("emailVerified", Some(json!(false))),
            ]),
            "data": profile,
        })));
    }
    let Some(access) = &tokens.access_token else {
        return Ok(None);
    };
    // debug_token app-binding check (BA verifyFacebookAccessToken):
    // Graph /me alone accepts tokens minted for any app.
    let app_token = format!("{}|{}", creds.client_id, creds.client_secret);
    let debug_url = format!(
        "https://graph.facebook.com/debug_token?{}",
        query_string(&[("input_token", access.clone()), ("access_token", app_token),])
    );
    let debug = get_json(client, &debug_url, None).await?;
    let data = debug.get("data").cloned().unwrap_or(Value::Null);
    let valid = data.get("is_valid").and_then(Value::as_bool) == Some(true)
        && data.get("app_id").and_then(Value::as_str) == Some(creds.client_id.as_str());
    let Some(token_user_id) = data.get("user_id").and_then(Value::as_str) else {
        return Ok(None);
    };
    if !valid {
        return Ok(None);
    }
    let profile = get_json(
        client,
        "https://graph.facebook.com/me?fields=id,name,email,picture",
        Some(access),
    )
    .await?;
    if profile.get("id").and_then(Value::as_str) != Some(token_user_id) {
        return Ok(None);
    }
    Ok(Some(json!({
        "user": user_json(&[
            ("name", claim_str(&profile, "name")),
            ("email", claim_str(&profile, "email")),
            ("image", profile.pointer("/picture/data/url").cloned()),
            ("emailVerified", Some(json!(
                profile.get("email_verified").and_then(Value::as_bool).unwrap_or(false)
            ))),
        ]),
        "data": profile,
    })))
}

async fn github_info(
    client: &reqwest::Client,
    tokens: &AccountTokens,
) -> Result<Option<Value>, String> {
    let Some(access) = &tokens.access_token else {
        return Ok(None);
    };
    let profile = match get_json(client, "https://api.github.com/user", Some(access)).await {
        Ok(profile) => profile,
        Err(_) => return Ok(None),
    };
    let emails = get_json(client, "https://api.github.com/user/emails", Some(access))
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
    let name = profile
        .get("name")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .or_else(|| profile.get("login").and_then(Value::as_str))
        .unwrap_or_default()
        .to_string();
    Ok(Some(json!({
        "user": user_json(&[
            ("name", Some(json!(name))),
            ("email", email.map(|e| json!(e))),
            ("image", claim_str(&profile, "avatar_url")),
            ("emailVerified", Some(json!(email_verified))),
        ]),
        "data": profile,
    })))
}
