//! Account handlers: sign-up, email verification, two-factor.
//! Split from http.rs (600-line module rule).

use axum::Json;
use axum::extract::{Query, State};
use axum::http::{HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use serde::Deserialize;
use serde_json::json;

use crate::errors::{AuthError, AuthResult};
use crate::http::{
    callback_check, cookie_header, form_csrf_check, outcome, rate_check, user_agent,
};
use crate::service::{self, AuthState};
use crate::{mfa, signup, two_factor};

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct SignUpEmail {
    name: String,
    email: String,
    password: String,
    image: Option<String>,
    #[serde(rename = "callbackURL")]
    callback_url: Option<String>,
    remember_me: Option<bool>,
}

pub(crate) async fn sign_up_email(
    State(state): State<AuthState>,
    headers: HeaderMap,
    Json(body): Json<SignUpEmail>,
) -> AuthResult<Response> {
    form_csrf_check(&state, &headers).await?;
    callback_check(&state, body.callback_url.as_deref(), "callbackURL").await?;
    let ip = rate_check(&state, &headers, "/sign-up/email")?;
    let o = signup::sign_up_email(
        &state,
        &body.name,
        &body.email,
        &body.password,
        body.image.as_deref(),
        body.remember_me.unwrap_or(true),
        &ip,
        user_agent(&headers).as_deref(),
    )
    .await?;
    Ok(outcome(o))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct SendVerificationEmail {
    email: String,
    #[serde(rename = "callbackURL")]
    callback_url: Option<String>,
}

pub(crate) async fn send_verification_email(
    State(state): State<AuthState>,
    headers: HeaderMap,
    Json(body): Json<SendVerificationEmail>,
) -> AuthResult<Response> {
    callback_check(&state, body.callback_url.as_deref(), "callbackURL").await?;
    rate_check(&state, &headers, "/send-verification-email")?;
    let session_user = signup::optional_session_user(&state, &cookie_header(&headers)).await?;
    signup::send_verification_email(
        &state,
        &body.email,
        body.callback_url.as_deref(),
        session_user.as_ref(),
    )
    .await?;
    Ok(Json(json!({ "status": true })).into_response())
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct VerifyEmailQuery {
    token: Option<String>,
    #[serde(rename = "callbackURL")]
    callback_url: Option<String>,
}

pub(crate) async fn verify_email(
    State(state): State<AuthState>,
    headers: HeaderMap,
    Query(q): Query<VerifyEmailQuery>,
) -> AuthResult<Response> {
    // BA originCheck(callbackURL) on this GET route.
    callback_check(&state, q.callback_url.as_deref(), "callbackURL").await?;
    let token = q
        .token
        .ok_or_else(|| AuthError::unauthorized("INVALID_TOKEN", "Invalid token"))?;
    let session_user = signup::optional_session_user(&state, &cookie_header(&headers)).await?;
    match signup::verify_email(
        &state,
        &token,
        q.callback_url.as_deref(),
        session_user.as_ref(),
    )
    .await?
    {
        signup::VerifyEmailOutcome::Redirect(url) => {
            Ok((StatusCode::FOUND, [("location", url)]).into_response())
        }
        signup::VerifyEmailOutcome::Json(body) => Ok(Json(body).into_response()),
    }
}

async fn host_org(state: &AuthState, headers: &HeaderMap) -> Option<String> {
    let host = headers
        .get("x-forwarded-host")
        .or_else(|| headers.get("host"))
        .and_then(|v| v.to_str().ok())
        .map(|h| h.split(',').next().unwrap_or_default().trim().to_string())
        .filter(|h| !h.is_empty());
    mfa::host_org(state, host.as_deref()).await
}

#[derive(Deserialize)]
pub(crate) struct TwoFactorEnable {
    password: Option<String>,
    method: Option<String>,
    issuer: Option<String>,
}

pub(crate) async fn two_factor_enable(
    State(state): State<AuthState>,
    headers: HeaderMap,
    Json(body): Json<TwoFactorEnable>,
) -> AuthResult<Response> {
    rate_check(&state, &headers, "/two-factor/enable")?;
    let (session, user) = service::require_session(&state, &cookie_header(&headers)).await?;
    let org = host_org(&state, &headers).await;
    let body = two_factor::enable(
        &state,
        &user,
        body.password.as_deref(),
        body.method.as_deref(),
        body.issuer.as_deref(),
        session.impersonated_by.is_some(),
        org.as_deref(),
    )
    .await?;
    Ok(Json(body).into_response())
}

#[derive(Deserialize)]
pub(crate) struct TwoFactorPassword {
    password: Option<String>,
    /// TOTP or backup code (disable / regenerate when enrolled).
    code: Option<String>,
}

pub(crate) async fn two_factor_disable(
    State(state): State<AuthState>,
    headers: HeaderMap,
    Json(body): Json<TwoFactorPassword>,
) -> AuthResult<Response> {
    rate_check(&state, &headers, "/two-factor/disable")?;
    let (session, user) = service::require_session(&state, &cookie_header(&headers)).await?;
    let org = host_org(&state, &headers).await;
    let o = two_factor::disable(
        &state,
        &user,
        body.password.as_deref(),
        body.code.as_deref(),
        &cookie_header(&headers),
        session.impersonated_by.is_some(),
        org.as_deref(),
    )
    .await?;
    Ok(outcome(o))
}

pub(crate) async fn two_factor_get_totp_uri(
    State(state): State<AuthState>,
    headers: HeaderMap,
    Json(body): Json<TwoFactorPassword>,
) -> AuthResult<Response> {
    rate_check(&state, &headers, "/two-factor/get-totp-uri")?;
    let (session, user) = service::require_session(&state, &cookie_header(&headers)).await?;
    let body = two_factor::get_totp_uri(
        &state,
        &user,
        session.impersonated_by.is_some(),
        body.password.as_deref(),
    )
    .await?;
    Ok(Json(body).into_response())
}

pub(crate) async fn two_factor_generate_backup_codes(
    State(state): State<AuthState>,
    headers: HeaderMap,
    Json(body): Json<TwoFactorPassword>,
) -> AuthResult<Response> {
    rate_check(&state, &headers, "/two-factor/generate-backup-codes")?;
    let (session, user) = service::require_session(&state, &cookie_header(&headers)).await?;
    let body = two_factor::generate_backup_codes_endpoint(
        &state,
        &user,
        body.password.as_deref(),
        body.code.as_deref(),
        session.impersonated_by.is_some(),
    )
    .await?;
    Ok(Json(body).into_response())
}

/// GET /two-factor/backup-codes — remaining count only, never
/// the stored codes themselves.
pub(crate) async fn two_factor_backup_codes_status(
    State(state): State<AuthState>,
    headers: HeaderMap,
) -> AuthResult<Response> {
    rate_check(&state, &headers, "/two-factor/backup-codes")?;
    let (_s, user) = service::require_session(&state, &cookie_header(&headers)).await?;
    let body = two_factor::backup_codes_status(&state, &user).await?;
    Ok(Json(body).into_response())
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct TwoFactorVerify {
    code: String,
    trust_device: Option<bool>,
    disable_session: Option<bool>,
}

pub(crate) async fn two_factor_verify_totp(
    State(state): State<AuthState>,
    headers: HeaderMap,
    Json(body): Json<TwoFactorVerify>,
) -> AuthResult<Response> {
    let ip = rate_check(&state, &headers, "/two-factor/verify-totp")?;
    mfa_ip_check(&state, &ip)?;
    let result = two_factor::verify_totp(
        &state,
        &cookie_header(&headers),
        &body.code,
        body.trust_device.unwrap_or(false),
        &ip,
        user_agent(&headers).as_deref(),
    )
    .await;
    match &result {
        Ok(o) => tracing::info!(cookies = o.cookies.len(), "auth.two_factor.verify_totp_ok"),
        Err(e) => tracing::warn!(error = ?e, "auth.two_factor.verify_totp_failed"),
    }
    Ok(outcome(result?))
}

pub(crate) async fn two_factor_verify_backup_code(
    State(state): State<AuthState>,
    headers: HeaderMap,
    Json(body): Json<TwoFactorVerify>,
) -> AuthResult<Response> {
    let ip = rate_check(&state, &headers, "/two-factor/verify-backup-code")?;
    mfa_ip_check(&state, &ip)?;
    let o = two_factor::verify_backup_code(
        &state,
        &cookie_header(&headers),
        &body.code,
        body.trust_device.unwrap_or(false),
        body.disable_session.unwrap_or(false),
        &ip,
        user_agent(&headers).as_deref(),
    )
    .await?;
    Ok(outcome(o))
}

/// Per-IP MFA attempt bucket (ip-limits.ts: 10/600s → 429).
fn mfa_ip_check(state: &AuthState, ip: &str) -> AuthResult<()> {
    let now = time::OffsetDateTime::now_utc().unix_timestamp();
    if state.ip_mfa.blocked_until(ip, now).is_some() {
        return Err(AuthError::too_many_requests());
    }
    state.ip_mfa.record(
        ip,
        now,
        state.config.ip_mfa_max,
        state.config.ip_mfa_window_secs,
        state.config.ip_mfa_window_secs,
    );
    Ok(())
}
