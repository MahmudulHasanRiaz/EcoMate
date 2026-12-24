//! BA link-social service (wave 27 lane A): POST /link-social
//! (redirect + idToken legs) plus the link leg of
//! GET /callback/{provider}. Token/list/unlink endpoints live in
//! `account_tokens`.
//!
//! Evidence: BA 1.7.30 dist `api/routes/account.mjs`,
//! `api/routes/callback.mjs`, `oauth2/link-account.mjs`,
//! `oauth2/state.mjs`, `crypto/purpose.mjs`; EcoMate auth-options
//! (accountLinking enabled, requireLocalEmailVerified false,
//! allowDifferentEmails/trustedProviders/encryptOAuthTokens
//! unset). Tokens/secrets are never logged.

use serde::{Deserialize, Serialize};
use serde_json::{Map, Value, json};
use sha2::{Digest, Sha256};
use time::{Duration, OffsetDateTime};

use crate::cookies;
use crate::errors::{AuthError, AuthResult};
use crate::formats::{
    generate_code_verifier, generate_oauth_state, oauth_state_identifier, parse_envelope,
    symmetric_decrypt, symmetric_encrypt,
};
use crate::model::{SessionRow, UserRow};
use crate::oauth::{IdTokenBody, StateData, base_url};
use crate::oauth_provider::{ProviderUser, authorization_url, provider_def};
use crate::repo;
use crate::repo_account::{self, merge_scopes, parse_stored_scopes};
use crate::repo_oauth::AccountTokens;
use crate::service::AuthState;

/// `link` object inside OAuth stateData (BA generateState link leg).
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LinkState {
    /// Session user starting the link.
    pub user_id: String,
    /// Session user email at link start (different-email gate).
    pub email: String,
    /// Purpose-key-encrypted session token (liveness proof on
    /// callback; never logged).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub encrypted_session_token: Option<String>,
}

/// BA `derivePurposeKey(secret, "oauth-link-session-token")`:
/// HKDF-SHA256, salt `better-auth:oauth-encryption:v1`, info
/// `better-auth:oauth-link-session-token:v1`, 32-byte output hex —
/// that hex string is then the symmetric-encrypt secret.
pub fn link_purpose_key(secret: &str) -> String {
    let prk = hmac_sha256(b"better-auth:oauth-encryption:v1", secret.as_bytes());
    let mut info = b"better-auth:oauth-link-session-token:v1".to_vec();
    info.push(1u8);
    hmac_sha256(&prk, &info)
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect()
}

/// HMAC-SHA256 (RFC 2104) — HKDF building block, no unwrap paths.
fn hmac_sha256(key: &[u8], message: &[u8]) -> [u8; 32] {
    let mut key_block = [0u8; 64];
    if key.len() > 64 {
        key_block[..32].copy_from_slice(&Sha256::digest(key));
    } else {
        key_block[..key.len()].copy_from_slice(key);
    }
    let mut inner = Sha256::new();
    inner.update(key_block.map(|b| b ^ 0x36));
    inner.update(message);
    let mut outer = Sha256::new();
    outer.update(key_block.map(|b| b ^ 0x5c));
    outer.update(inner.finalize());
    outer.finalize().into()
}

/// Encrypt the session token for link state, BA secret-config
/// semantics: versioned secrets → `$ba$<current>$<hex>` envelope
/// (current = first BETTER_AUTH_SECRETS entry), else bare hex.
pub fn encrypt_link_session_token(state: &AuthState, token: &str) -> AuthResult<String> {
    match state.config.secret_versions.first() {
        Some((version, secret)) => {
            let hex = symmetric_encrypt(&link_purpose_key(secret), token)?;
            Ok(format!("$ba${version}${hex}"))
        }
        None => Ok(symmetric_encrypt(
            &link_purpose_key(&state.config.secret),
            token,
        )?),
    }
}

/// Decrypt a link-state session token (envelope or bare/legacy).
pub fn decrypt_link_session_token(state: &AuthState, stored: &str) -> Option<String> {
    if let Some((version, hex)) = parse_envelope(stored) {
        let secret = state
            .config
            .secret_versions
            .iter()
            .find(|(v, _)| *v == version)
            .map(|(_, s)| s.as_str())?;
        return symmetric_decrypt(&link_purpose_key(secret), hex).ok();
    }
    symmetric_decrypt(&link_purpose_key(&state.config.secret), stored).ok()
}

/// POST /link-social body (BA linkSocialAccount schema subset).
#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LinkSocialBody {
    /// Provider id.
    pub provider: String,
    /// Callback URL after linking.
    #[serde(rename = "callbackURL")]
    pub callback_url: Option<String>,
    /// Error callback URL.
    #[serde(rename = "errorCallbackURL")]
    pub error_callback_url: Option<String>,
    /// Suppress Location header.
    pub disable_redirect: Option<bool>,
    /// Extra scopes.
    pub scopes: Option<Vec<String>>,
    /// Explicit sign-up request (carried in state, BA parity).
    pub request_sign_up: Option<bool>,
    /// Login hint (email).
    pub login_hint: Option<String>,
    /// Extra authorization params (reserved keys rejected, BA zod).
    pub additional_params: Option<Map<String, Value>>,
    /// Pass-through data merged into stateData (BA parity).
    pub additional_data: Option<Map<String, Value>>,
    /// Google ID-token branch.
    pub id_token: Option<IdTokenBody>,
}

/// link-social outcome: JSON body + cookies + optional Location.
pub struct LinkOutcome {
    /// `{url, redirect}` or `{url:"", status:true, redirect:false}`.
    pub body: Value,
    /// Set-Cookie headers (state cookie on redirect leg).
    pub cookies: Vec<String>,
    /// Location header when redirect is enabled.
    pub location: Option<String>,
}

const RESERVED_PARAMS: [&str; 8] = [
    "state",
    "client_id",
    "redirect_uri",
    "response_type",
    "code_challenge",
    "code_challenge_method",
    "nonce",
    "scope",
];

/// POST /link-social (sensitive session enforced by handler).
/// EcoMate divergence, same as sign-in/social: a configured
/// provider with empty credentials is 404 PROVIDER_NOT_FOUND.
pub async fn link_social(
    state: &AuthState,
    host: &str,
    session: &SessionRow,
    user: &UserRow,
    body: &LinkSocialBody,
) -> AuthResult<LinkOutcome> {
    let Some(def) = provider_def(&body.provider) else {
        return Err(AuthError::not_found(
            "PROVIDER_NOT_FOUND",
            "Provider not found",
        ));
    };
    let Some(creds) = state.social_creds(def.id) else {
        return Err(AuthError::not_found(
            "PROVIDER_NOT_FOUND",
            "Provider not found",
        ));
    };
    if let Some(id_token) = &body.id_token {
        return link_social_id_token(state, def.id, &creds, user, id_token).await;
    }
    let additional: Vec<(String, String)> = body
        .additional_params
        .as_ref()
        .map(|map| {
            map.iter()
                .filter_map(|(k, v)| v.as_str().map(|s| (k.clone(), s.to_string())))
                .collect()
        })
        .unwrap_or_default();
    if additional
        .iter()
        .any(|(k, _)| RESERVED_PARAMS.contains(&k.as_str()))
    {
        return Err(AuthError::bad_request(
            "VALIDATION_ERROR",
            "additionalParams cannot include reserved OAuth parameters",
        ));
    }
    let oauth_state = generate_oauth_state();
    let code_verifier = generate_code_verifier();
    let now = OffsetDateTime::now_utc();
    let state_data = StateData {
        callback_url: body
            .callback_url
            .clone()
            .unwrap_or_else(|| base_url(state, host)),
        code_verifier: code_verifier.clone(),
        error_url: body.error_callback_url.clone(),
        new_user_url: None,
        expires_at: now.unix_timestamp() * 1000 + 600_000,
        request_sign_up: body.request_sign_up,
        oauth_state: Some(oauth_state.clone()),
        link: Some(LinkState {
            user_id: user.id.clone(),
            email: user.email.clone(),
            encrypted_session_token: Some(encrypt_link_session_token(state, &session.token)?),
        }),
    };
    // BA spreads additionalData under the state keys (state wins).
    let mut value = serde_json::to_value(&state_data)
        .map_err(|e| AuthError::internal_logged("account_link.state_to_value", e))?;
    if let (Some(extra), Some(obj)) = (&body.additional_data, value.as_object_mut()) {
        for (k, v) in extra {
            obj.entry(k.clone()).or_insert_with(|| v.clone());
        }
    }
    let value = serde_json::to_string(&value)
        .map_err(|e| AuthError::internal_logged("account_link.state_serialize", e))?;
    repo::replace_verification(
        &state.pool,
        &oauth_state_identifier(&oauth_state),
        &value,
        now + Duration::seconds(600),
        now,
    )
    .await?;
    let redirect_uri = format!("{}/callback/{}", base_url(state, host), def.id);
    let url = authorization_url(
        &def,
        &creds,
        &oauth_state,
        &code_verifier,
        &redirect_uri,
        body.scopes.as_deref(),
        body.login_hint.as_deref(),
        &additional,
    );
    let state_cookie = cookies::signed_cookie(
        cookies::STATE_COOKIE,
        &oauth_state,
        &state.config.secret,
        300,
    )?;
    let redirect = !body.disable_redirect.unwrap_or(false);
    Ok(LinkOutcome {
        body: json!({ "url": url, "redirect": redirect }),
        cookies: vec![state_cookie],
        location: redirect.then_some(url),
    })
}

/// link-social idToken leg (Google only here; Facebook idToken
/// verification is a named gap, same as sign-in/social wave 17).
async fn link_social_id_token(
    state: &AuthState,
    provider_id: &str,
    creds: &crate::config::ProviderCreds,
    user: &UserRow,
    id_token: &IdTokenBody,
) -> AuthResult<LinkOutcome> {
    if provider_id != "google" {
        return Err(AuthError::not_found(
            "ID_TOKEN_NOT_SUPPORTED",
            "id_token not supported",
        ));
    }
    let info = state
        .oauth_client
        .verify_google_id_token(creds, &id_token.token, id_token.nonce.as_deref())
        .await
        .map_err(|e| AuthError::internal_logged("account_link.google_id_token_verify", e))?;
    let Some(info) = info else {
        return Err(AuthError::unauthorized("INVALID_TOKEN", "Invalid token"));
    };
    let Some(email) = info.email.clone().filter(|e| !e.is_empty()) else {
        return Err(AuthError::unauthorized(
            "USER_EMAIL_NOT_FOUND",
            "User email not found",
        ));
    };
    let tokens = AccountTokens {
        access_token: id_token.access_token.clone(),
        refresh_token: id_token.refresh_token.clone(),
        id_token: Some(id_token.token.clone()),
        ..Default::default()
    };
    let now = OffsetDateTime::now_utc();
    let existing = repo::account_by_provider_key(&state.pool, provider_id, &info.subject).await?;
    if let Some(account) = existing {
        if account.user_id != user.id {
            return Err(AuthError::conflict(
                "SOCIAL_ACCOUNT_ALREADY_LINKED",
                "Social account already linked",
            ));
        }
        repo_account::update_account_tokens(&state.pool, &account.id, &tokens, None, now).await?;
        return Ok(linked_outcome());
    }
    // No trustedProviders in EcoMate: provider must assert a
    // verified email, and it must match the session user's email
    // (allowDifferentEmails unset).
    if !info.email_verified {
        return Err(AuthError::unauthorized(
            "LINKING_NOT_ALLOWED",
            "Account not linked - linking not allowed",
        ));
    }
    if email.to_lowercase() != user.email.to_lowercase() {
        return Err(AuthError::unauthorized(
            "LINKING_DIFFERENT_EMAILS_NOT_ALLOWED",
            "Account not linked - different emails not allowed",
        ));
    }
    repo::insert_oauth_account(
        &state.pool,
        provider_id,
        &info.subject,
        &user.id,
        &tokens,
        now,
    )
    .await
    .map_err(|e| {
        tracing::error!(context = "account_link.create_account", error = %e, "auth.internal_error");
        AuthError::expectation_failed(
            "LINKING_FAILED",
            "Account not linked - unable to create account",
        )
    })?;
    Ok(linked_outcome())
}

fn linked_outcome() -> LinkOutcome {
    LinkOutcome {
        body: json!({ "url": "", "status": true, "redirect": false }),
        cookies: vec![],
        location: None,
    }
}

/// Callback link leg (BA `linkOAuthAccount`): returns `Err(code)`
/// for the `?error=` redirect, `Ok(())` when linked. No new
/// session is minted; the starting session must still be live.
pub async fn callback_link(
    state: &AuthState,
    link: &LinkState,
    provider_id: &str,
    info: &ProviderUser,
    tokens: &AccountTokens,
) -> AuthResult<Result<(), &'static str>> {
    if let Some(encrypted) = &link.encrypted_session_token {
        let live = match decrypt_link_session_token(state, encrypted) {
            Some(token) => repo::session_by_token(&state.pool, &token)
                .await?
                .is_some_and(|s| {
                    s.user_id == link.user_id && s.expires_at > OffsetDateTime::now_utc()
                }),
            None => false,
        };
        if !live {
            return Ok(Err("unable_to_link_account"));
        }
    }
    if !info.email_verified {
        return Ok(Err("unable_to_link_account"));
    }
    let email = info.email.clone().unwrap_or_default();
    if email.to_lowercase() != link.email.to_lowercase() {
        return Ok(Err("email_does_not_match"));
    }
    let now = OffsetDateTime::now_utc();
    let existing = repo::account_by_provider_key(&state.pool, provider_id, &info.subject).await?;
    match existing {
        Some(account) if account.user_id != link.user_id => {
            Ok(Err("account_already_linked_to_different_user"))
        }
        Some(account) => {
            let full = repo_account::account_by_id(&state.pool, &account.id).await?;
            let incoming: Vec<String> = parse_stored_scopes(tokens.scope.as_deref());
            let merged = merge_scopes(full.as_ref().and_then(|a| a.scope.as_deref()), &incoming);
            repo_account::update_account_tokens(
                &state.pool,
                &account.id,
                tokens,
                (!merged.is_empty()).then_some(merged.as_str()),
                now,
            )
            .await?;
            Ok(Ok(()))
        }
        None => {
            repo::insert_oauth_account(
                &state.pool,
                provider_id,
                &info.subject,
                &link.user_id,
                tokens,
                now,
            )
            .await?;
            Ok(Ok(()))
        }
    }
}
