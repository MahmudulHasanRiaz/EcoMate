//! BA account token endpoints (wave 27 lane A):
//! POST /get-access-token, POST /refresh-token,
//! GET /account-info, GET /list-accounts, POST /unlink-account.
//!
//! Evidence: BA 1.7.30 dist `api/routes/account.mjs`;
//! EcoMate auth-options (allowUnlinkingAll/storeAccountCookie/
//! encryptOAuthTokens unset).
//!
//! Security: every endpoint acts only on accounts owned by the
//! session user (BA `resolveUserId`: over HTTP the session always
//! wins, a body `userId` can never select another user). Provider
//! tokens are returned only to that owner and never logged.

use serde::Deserialize;
use serde_json::{Map, Value, json};
use time::OffsetDateTime;

use crate::errors::{AuthError, AuthResult};
use crate::model::iso_ms;
use crate::oauth_provider::provider_def;
use crate::repo_account::{self, FullAccountRow, parse_stored_scopes};
use crate::repo_oauth::AccountTokens;
use crate::service::AuthState;

/// Account selection (BA `accountSelectionSchema` strict union).
/// `user_id` is accepted for shape parity but ignored over HTTP:
/// the session user always wins (BA resolveUserId).
#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AccountSelection {
    /// Better Auth account id.
    pub account_id: Option<String>,
    /// Select via signed account cookie (storeAccountCookie unset
    /// in EcoMate → always ACCOUNT_NOT_FOUND, BA parity).
    pub use_account_cookie: Option<bool>,
    /// Ignored over HTTP (session wins).
    pub user_id: Option<String>,
}

impl AccountSelection {
    pub(crate) fn validate(&self) -> AuthResult<()> {
        let by_id = self.account_id.as_deref().is_some_and(|s| !s.is_empty());
        let by_cookie = self.use_account_cookie == Some(true);
        if by_id == by_cookie {
            return Err(AuthError::bad_request(
                "VALIDATION_ERROR",
                "Validation Error",
            ));
        }
        Ok(())
    }
}

/// Resolve the selected account among the session user's own
/// accounts only — another user's account id is ACCOUNT_NOT_FOUND.
async fn resolve_account(
    state: &AuthState,
    user_id: &str,
    selection: &AccountSelection,
) -> AuthResult<FullAccountRow> {
    selection.validate()?;
    let Some(account_id) = &selection.account_id else {
        // useAccountCookie with storeAccountCookie unset.
        return Err(AuthError::bad_request(
            "ACCOUNT_NOT_FOUND",
            "Account not found",
        ));
    };
    repo_account::list_accounts(&state.pool, user_id)
        .await?
        .into_iter()
        .find(|a| &a.id == account_id)
        .ok_or_else(|| AuthError::bad_request("ACCOUNT_NOT_FOUND", "Account not found"))
}

/// Provider def + creds for a stored account; `None` = provider not
/// configured in EcoMate (e.g. `credential` rows).
fn account_provider(
    state: &AuthState,
    account: &FullAccountRow,
) -> Option<(
    crate::oauth_provider::ProviderDef,
    crate::config::ProviderCreds,
)> {
    let def = provider_def(&account.provider_id)?;
    let creds = state.config.social.get(def.id)?.clone();
    Some((def, creds))
}

struct ValidToken {
    access_token: String,
    access_token_expires_at: Option<OffsetDateTime>,
    scopes: Vec<String>,
    id_token: Option<String>,
}

/// BA `getValidAccessToken`: refresh + persist when the stored
/// token expires within 5 s and a refresh token exists.
async fn valid_access_token(state: &AuthState, account: &FullAccountRow) -> AuthResult<ValidToken> {
    let Some((def, creds)) = account_provider(state, account) else {
        return Err(AuthError::bad_request(
            "PROVIDER_NOT_SUPPORTED",
            format!("Provider {} is not supported.", account.provider_id),
        ));
    };
    let now = OffsetDateTime::now_utc();
    let expired = account
        .access_token_expires_at
        .is_some_and(|exp| (exp - now).whole_seconds() < 5);
    let mut access_token = account.access_token.clone().unwrap_or_default();
    let mut expires_at = account.access_token_expires_at;
    let mut id_token = account.id_token.clone();
    if expired && let Some(refresh) = &account.refresh_token {
        let refreshed = if creds.enabled() {
            state
                .oauth_client
                .refresh_access_token(&def, &creds, refresh)
                .await
                .map_err(|_| failed_access_token())?
        } else {
            return Err(failed_access_token());
        };
        let persist = AccountTokens {
            access_token: refreshed.access_token.clone(),
            refresh_token: refreshed.refresh_token.clone(),
            id_token: refreshed
                .id_token
                .clone()
                .or_else(|| account.id_token.clone()),
            access_token_expires_at: refreshed.access_token_expires_at,
            refresh_token_expires_at: refreshed
                .refresh_token_expires_at
                .or(account.refresh_token_expires_at),
            scope: None,
        };
        repo_account::update_account_tokens(&state.pool, &account.id, &persist, None, now).await?;
        if let Some(token) = refreshed.access_token {
            access_token = token;
        }
        if refreshed.access_token_expires_at.is_some() {
            expires_at = refreshed.access_token_expires_at;
        }
        if refreshed.id_token.is_some() {
            id_token = refreshed.id_token;
        }
    }
    Ok(ValidToken {
        access_token,
        access_token_expires_at: expires_at,
        scopes: parse_stored_scopes(account.scope.as_deref()),
        id_token,
    })
}

fn failed_access_token() -> AuthError {
    AuthError::bad_request(
        "FAILED_TO_GET_ACCESS_TOKEN",
        "Failed to get a valid access token",
    )
}

/// POST /get-access-token — owner-only token return.
pub async fn get_access_token(
    state: &AuthState,
    user_id: &str,
    selection: &AccountSelection,
) -> AuthResult<Value> {
    let account = resolve_account(state, user_id, selection).await?;
    let token = valid_access_token(state, &account).await?;
    let mut body = Map::new();
    body.insert("accessToken".into(), json!(token.access_token));
    if let Some(exp) = token.access_token_expires_at {
        body.insert("accessTokenExpiresAt".into(), json!(iso_ms(exp)));
    }
    body.insert("scopes".into(), json!(token.scopes));
    if let Some(id_token) = token.id_token {
        body.insert("idToken".into(), json!(id_token));
    }
    Ok(Value::Object(body))
}

/// POST /refresh-token — forced refresh + persist, owner-only.
pub async fn refresh_token(
    state: &AuthState,
    user_id: &str,
    selection: &AccountSelection,
) -> AuthResult<Value> {
    let account = resolve_account(state, user_id, selection).await?;
    let Some((def, creds)) = account_provider(state, &account) else {
        return Err(AuthError::bad_request(
            "PROVIDER_NOT_SUPPORTED",
            format!("Provider {} is not supported.", account.provider_id),
        ));
    };
    // All EcoMate providers support refresh (BA dist); a provider
    // without it would be TOKEN_REFRESH_NOT_SUPPORTED here.
    let Some(stored_refresh) = &account.refresh_token else {
        return Err(AuthError::bad_request(
            "REFRESH_TOKEN_NOT_FOUND",
            "Refresh token not found",
        ));
    };
    if !creds.enabled() {
        return Err(failed_refresh());
    }
    let tokens = state
        .oauth_client
        .refresh_access_token(&def, &creds, stored_refresh)
        .await
        .map_err(|_| failed_refresh())?;
    let now = OffsetDateTime::now_utc();
    let persist = AccountTokens {
        access_token: tokens.access_token.clone(),
        refresh_token: tokens.refresh_token.clone(),
        id_token: tokens.id_token.clone().or_else(|| account.id_token.clone()),
        access_token_expires_at: tokens.access_token_expires_at,
        refresh_token_expires_at: tokens
            .refresh_token_expires_at
            .or(account.refresh_token_expires_at),
        scope: None,
    };
    let updated =
        repo_account::update_account_tokens(&state.pool, &account.id, &persist, None, now).await?;
    let mut body = Map::new();
    body.insert("accessToken".into(), json!(tokens.access_token));
    body.insert(
        "refreshToken".into(),
        json!(
            tokens
                .refresh_token
                .clone()
                .unwrap_or_else(|| stored_refresh.clone())
        ),
    );
    if let Some(exp) = tokens.access_token_expires_at {
        body.insert("accessTokenExpiresAt".into(), json!(iso_ms(exp)));
    }
    if let Some(exp) = persist.refresh_token_expires_at {
        body.insert("refreshTokenExpiresAt".into(), json!(iso_ms(exp)));
    }
    if let Some(scope) = updated.and_then(|a| a.scope).or(account.scope.clone()) {
        body.insert("scope".into(), json!(scope));
    }
    if let Some(id_token) = persist.id_token {
        body.insert("idToken".into(), json!(id_token));
    }
    body.insert("providerId".into(), json!(account.provider_id));
    body.insert("accountId".into(), json!(account.id));
    Ok(Value::Object(body))
}

fn failed_refresh() -> AuthError {
    AuthError::bad_request(
        "FAILED_TO_REFRESH_ACCESS_TOKEN",
        "Failed to refresh access token",
    )
}

/// GET /account-info — provider profile for the owner's account.
pub async fn account_info(
    state: &AuthState,
    user_id: &str,
    selection: &AccountSelection,
) -> AuthResult<Value> {
    let account = resolve_account(state, user_id, selection).await?;
    let Some((def, creds)) = account_provider(state, &account) else {
        return Err(AuthError::bad_request(
            "PROVIDER_NOT_CONFIGURED",
            "Account is not associated with a configured social provider.",
        ));
    };
    let token = valid_access_token(state, &account).await?;
    if token.access_token.is_empty() {
        return Err(AuthError::bad_request(
            "ACCESS_TOKEN_NOT_FOUND",
            "Access token not found",
        ));
    }
    let tokens = AccountTokens {
        access_token: Some(token.access_token),
        id_token: token.id_token,
        ..Default::default()
    };
    let info = state
        .oauth_client
        .account_info(&def, &creds, &tokens)
        .await
        .map_err(|_| {
            AuthError::unauthorized("FAILED_TO_GET_USER_INFO", "Failed to get user info")
        })?;
    let Some(mut info) = info else {
        return Err(AuthError::unauthorized(
            "FAILED_TO_GET_USER_INFO",
            "Failed to get user info",
        ));
    };
    if let Some(obj) = info.as_object_mut() {
        obj.insert(
            "account".into(),
            json!({
                "id": account.id,
                "providerId": account.provider_id,
                "accountId": account.account_id,
            }),
        );
    }
    Ok(info)
}

/// GET /list-accounts — token fields never exposed.
pub async fn list_accounts(state: &AuthState, user_id: &str) -> AuthResult<Value> {
    let accounts = repo_account::list_accounts(&state.pool, user_id).await?;
    Ok(Value::Array(
        accounts.iter().map(FullAccountRow::to_list_json).collect(),
    ))
}

/// POST /unlink-account (fresh session enforced by handler).
/// allowUnlinkingAll unset: the last account cannot be unlinked.
pub async fn unlink_account(
    state: &AuthState,
    user_id: &str,
    account_id: &str,
) -> AuthResult<Value> {
    let accounts = repo_account::list_accounts(&state.pool, user_id).await?;
    if accounts.len() == 1 {
        return Err(AuthError::bad_request(
            "FAILED_TO_UNLINK_LAST_ACCOUNT",
            "You can't unlink your last account",
        ));
    }
    if !accounts.iter().any(|a| a.id == account_id) {
        return Err(AuthError::bad_request(
            "ACCOUNT_NOT_FOUND",
            "Account not found",
        ));
    }
    repo_account::delete_account(&state.pool, account_id, user_id).await?;
    Ok(json!({ "status": true }))
}
