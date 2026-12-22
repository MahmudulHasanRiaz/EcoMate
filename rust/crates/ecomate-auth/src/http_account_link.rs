//! HTTP handlers: BA account endpoints (wave 27 lane A).
//! Route table lives in `http::router`.
//!
//! Session gates per BA 1.7.30 `api/routes/account.mjs`:
//! link-social = sensitiveSessionMiddleware (authoritative DB
//! session), unlink-account = freshSessionMiddleware (freshAge
//! 1 d in EcoMate auth-options), list-accounts = sessionMiddleware,
//! get-access-token/refresh-token/account-info resolve the user
//! from the session with cookie cache bypassed. `require_session`
//! is DB-resolved, satisfying all of these (stricter than cookie
//! cache for list-accounts, consistent with existing handlers).

use axum::Json;
use axum::extract::{Query, State};
use axum::http::HeaderMap;
use axum::response::{IntoResponse, Response};
use serde::Deserialize;

use crate::account_link::{self, LinkSocialBody};
use crate::account_tokens::{self, AccountSelection};
use crate::cookies;
use crate::errors::{AuthError, AuthResult};
use crate::http::{callback_check, cookie_header, rate_check, with_cookies};
use crate::service::{self, AuthState};

fn host_header(headers: &HeaderMap) -> String {
    headers
        .get("host")
        .and_then(|v| v.to_str().ok())
        .unwrap_or_default()
        .to_string()
}

/// POST /link-social (sensitive session).
pub async fn link_social(
    State(state): State<AuthState>,
    headers: HeaderMap,
    Json(body): Json<LinkSocialBody>,
) -> AuthResult<Response> {
    callback_check(&state, body.callback_url.as_deref(), "callbackURL").await?;
    callback_check(
        &state,
        body.error_callback_url.as_deref(),
        "errorCallbackURL",
    )
    .await?;
    rate_check(&state, &headers, "/link-social")?;
    let (session, user) = service::require_session(&state, &cookie_header(&headers)).await?;
    let outcome =
        account_link::link_social(&state, &host_header(&headers), &session, &user, &body).await?;
    let mut res = with_cookies(outcome.body, outcome.cookies);
    if let Some(location) = outcome.location
        && let Ok(v) = location.parse()
    {
        res.headers_mut().insert("location", v);
    }
    Ok(res)
}

/// GET /list-accounts.
pub async fn list_accounts(
    State(state): State<AuthState>,
    headers: HeaderMap,
) -> AuthResult<Response> {
    rate_check(&state, &headers, "/list-accounts")?;
    let (_session, user) = service::require_session(&state, &cookie_header(&headers)).await?;
    Ok(Json(account_tokens::list_accounts(&state, &user.id).await?).into_response())
}

/// unlink-account body.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UnlinkBody {
    account_id: String,
}

/// POST /unlink-account (fresh session: created within freshAge).
pub async fn unlink_account(
    State(state): State<AuthState>,
    headers: HeaderMap,
    Json(body): Json<UnlinkBody>,
) -> AuthResult<Response> {
    rate_check(&state, &headers, "/unlink-account")?;
    let (session, user) = service::require_session(&state, &cookie_header(&headers)).await?;
    if !cookies::is_fresh(&session, time::OffsetDateTime::now_utc()) {
        return Err(AuthError::forbidden(
            "SESSION_NOT_FRESH",
            "Session is not fresh",
        ));
    }
    Ok(
        Json(account_tokens::unlink_account(&state, &user.id, &body.account_id).await?)
            .into_response(),
    )
}

/// POST /get-access-token (owner-only; session user wins).
pub async fn get_access_token(
    State(state): State<AuthState>,
    headers: HeaderMap,
    Json(body): Json<AccountSelection>,
) -> AuthResult<Response> {
    rate_check(&state, &headers, "/get-access-token")?;
    let (_session, user) = service::require_session(&state, &cookie_header(&headers)).await?;
    Ok(Json(account_tokens::get_access_token(&state, &user.id, &body).await?).into_response())
}

/// POST /refresh-token (owner-only; session user wins).
pub async fn refresh_token(
    State(state): State<AuthState>,
    headers: HeaderMap,
    Json(body): Json<AccountSelection>,
) -> AuthResult<Response> {
    rate_check(&state, &headers, "/refresh-token")?;
    let (_session, user) = service::require_session(&state, &cookie_header(&headers)).await?;
    Ok(Json(account_tokens::refresh_token(&state, &user.id, &body).await?).into_response())
}

/// GET /account-info?accountId=… (owner-only; session user wins).
pub async fn account_info(
    State(state): State<AuthState>,
    headers: HeaderMap,
    Query(q): Query<AccountSelection>,
) -> AuthResult<Response> {
    rate_check(&state, &headers, "/account-info")?;
    let (_session, user) = service::require_session(&state, &cookie_header(&headers)).await?;
    Ok(Json(account_tokens::account_info(&state, &user.id, &q).await?).into_response())
}
