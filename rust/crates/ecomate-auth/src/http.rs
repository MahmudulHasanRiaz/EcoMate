//! Axum router: `/api/better-auth/*` + `/internal/*` + `/health`.
//! Route table = parity surface; unimplemented BA endpoints return
//! honest 501 with BA error shape, never fake success.

use axum::extract::{Query, State};
use axum::http::{HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Json, Router};
use serde::Deserialize;
use serde_json::{Value, json};

use crate::cookies;
use crate::errors::{AuthError, AuthResult};
use crate::http_account::*;
use crate::http_internal::{
    internal_impersonation_issue, internal_membership, internal_memberships, internal_mfa_reset,
    internal_mfa_tenant_policy,
};
use crate::origin::{self, OriginHeaders};
use crate::otp;
use crate::repo;
use crate::service::{self, AuthState, SignInOutcome};

pub(crate) fn cookie_header(headers: &HeaderMap) -> String {
    headers
        .get("cookie")
        .and_then(|v| v.to_str().ok())
        .unwrap_or_default()
        .to_string()
}

pub(crate) fn client_ip(headers: &HeaderMap) -> String {
    // Trusted-proxy walk parity is corpus-owed; take last XFF entry
    // (Caddy appends its peer) — never the forgeable leftmost.
    headers
        .get("x-forwarded-for")
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.rsplit(',').next())
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| "unknown".to_string())
}

pub(crate) fn user_agent(headers: &HeaderMap) -> Option<String> {
    headers
        .get("user-agent")
        .and_then(|v| v.to_str().ok())
        .map(str::to_string)
}

pub(crate) fn with_cookies(body: Value, cookies: Vec<String>) -> Response {
    let mut res = Json(body).into_response();
    for c in cookies {
        if let Ok(v) = c.parse() {
            res.headers_mut().append("set-cookie", v);
        }
    }
    res
}

pub(crate) fn outcome(o: SignInOutcome) -> Response {
    with_cookies(o.body, o.cookies)
}

fn origin_headers(headers: &HeaderMap) -> OriginHeaders {
    let get = |name: &str| {
        headers
            .get(name)
            .and_then(|v| v.to_str().ok())
            .map(str::to_string)
    };
    OriginHeaders {
        origin: get("origin"),
        referer: get("referer"),
        has_cookie: headers.contains_key("cookie"),
        sec_fetch_site: get("sec-fetch-site"),
        sec_fetch_mode: get("sec-fetch-mode"),
        sec_fetch_dest: get("sec-fetch-dest"),
    }
}

/// Form-CSRF gate for credential endpoints (BA formCsrfMiddleware).
pub(crate) async fn form_csrf_check(state: &AuthState, headers: &HeaderMap) -> AuthResult<()> {
    let registry_hosts = state.registry.hosts().await;
    origin::validate_form_csrf(&state.config, &registry_hosts, &origin_headers(headers))
}

/// Callback-URL trust check (BA origin middleware labels).
pub(crate) async fn callback_check(
    state: &AuthState,
    url: Option<&str>,
    label: &str,
) -> AuthResult<()> {
    let registry_hosts = state.registry.hosts().await;
    origin::validate_callback_url(&state.config, &registry_hosts, url, label)
}

pub(crate) fn rate_check(state: &AuthState, headers: &HeaderMap, path: &str) -> AuthResult<String> {
    let ip = client_ip(headers);
    let now = time::OffsetDateTime::now_utc().unix_timestamp();
    if !state.rate.allow(&ip, path, now) {
        return Err(AuthError::too_many_requests());
    }
    Ok(ip)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct SignInEmail {
    email: String,
    password: String,
    remember_me: Option<bool>,
    #[serde(rename = "callbackURL")]
    callback_url: Option<String>,
}

async fn sign_in_email(
    State(state): State<AuthState>,
    headers: HeaderMap,
    Json(body): Json<SignInEmail>,
) -> AuthResult<Response> {
    form_csrf_check(&state, &headers).await?;
    callback_check(&state, body.callback_url.as_deref(), "callbackURL").await?;
    let ip = rate_check(&state, &headers, "/sign-in/email")?;
    let o = service::sign_in_email(
        &state,
        &body.email,
        &body.password,
        body.remember_me.unwrap_or(true),
        &ip,
        user_agent(&headers).as_deref(),
        &cookie_header(&headers),
    )
    .await?;
    Ok(outcome(o))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct GetSessionQuery {
    disable_cookie_cache: Option<bool>,
}

async fn get_session(
    State(state): State<AuthState>,
    headers: HeaderMap,
    Query(q): Query<GetSessionQuery>,
) -> AuthResult<Response> {
    rate_check(&state, &headers, "/get-session")?;
    let cookie = cookie_header(&headers);
    let resolved =
        service::get_session(&state, &cookie, q.disable_cookie_cache.unwrap_or(false)).await?;
    // Outcome only (host/found/flags; never cookie/token):
    // reload-bounce diagnosis needs proof get-session was hit.
    tracing::info!(
        host = headers
            .get(axum::http::header::HOST)
            .and_then(|v| v.to_str().ok())
            .unwrap_or(""),
        found = resolved.is_some(),
        cookie_present = cookie.contains("better-auth.session_token"),
        disable_cookie_cache = q.disable_cookie_cache.unwrap_or(false),
        "auth.get_session"
    );
    match resolved {
        Some(r) => Ok(with_cookies(
            json!({ "session": r.session, "user": r.user }),
            r.cookies,
        )),
        None => Ok(Json(Value::Null).into_response()),
    }
}

async fn sign_out(State(state): State<AuthState>, headers: HeaderMap) -> AuthResult<Response> {
    if let Some(token) =
        cookies::session_token_from_cookies(&cookie_header(&headers), &state.config.secret)
    {
        repo::delete_session_by_token(&state.pool, &token).await?;
    }
    Ok(with_cookies(
        json!({ "success": true }),
        vec![
            cookies::clear_cookie(cookies::SESSION_COOKIE),
            cookies::clear_cookie(cookies::SESSION_DATA_COOKIE),
            cookies::clear_cookie(cookies::DONT_REMEMBER_COOKIE),
            cookies::clear_cookie(cookies::ADMIN_SESSION_COOKIE),
        ],
    ))
}

async fn list_sessions(State(state): State<AuthState>, headers: HeaderMap) -> AuthResult<Response> {
    let (_s, user) = service::require_session(&state, &cookie_header(&headers)).await?;
    let sessions = repo::list_sessions(&state.pool, &user.id).await?;
    // Raw session tokens are never exposed to clients (server.ts).
    let list: Vec<Value> = sessions
        .iter()
        .map(|s| {
            let mut v = s.to_json();
            if let Some(obj) = v.as_object_mut() {
                obj.remove("token");
            }
            v
        })
        .collect();
    Ok(Json(Value::Array(list)).into_response())
}

async fn revoke_sessions(
    State(state): State<AuthState>,
    headers: HeaderMap,
) -> AuthResult<Response> {
    let (_s, user) = service::require_session(&state, &cookie_header(&headers)).await?;
    repo::delete_user_sessions(&state.pool, &user.id).await?;
    Ok(Json(json!({ "status": true })).into_response())
}

async fn revoke_other_sessions(
    State(state): State<AuthState>,
    headers: HeaderMap,
) -> AuthResult<Response> {
    let (session, user) = service::require_session(&state, &cookie_header(&headers)).await?;
    repo::delete_other_sessions(&state.pool, &user.id, &session.token).await?;
    Ok(Json(json!({ "status": true })).into_response())
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct RevokeSession {
    /// Better Auth contract field. Optional here: the console
    /// never receives tokens (list-sessions strips them), so it
    /// revokes by `sessionId` instead.
    #[serde(default)]
    token: Option<String>,
    #[serde(default)]
    session_id: Option<String>,
}

async fn revoke_session(
    State(state): State<AuthState>,
    headers: HeaderMap,
    Json(body): Json<RevokeSession>,
) -> AuthResult<Response> {
    let (_s, user) = service::require_session(&state, &cookie_header(&headers)).await?;
    // Exactly one selector; both/neither is a client error, never
    // a silent no-op success. Ownership is enforced in SQL /
    // by the token row's userId, so another user's session can
    // never be revoked here. Token values are never logged or
    // returned.
    match (body.session_id.as_deref(), body.token.as_deref()) {
        (Some(session_id), None) if !session_id.trim().is_empty() => {
            repo::delete_session_by_id_for_user(&state.pool, session_id, &user.id).await?;
        }
        (None, Some(token)) if !token.is_empty() => {
            if let Some(target) = repo::session_by_token(&state.pool, token).await?
                && target.user_id == user.id
            {
                repo::delete_session_by_token(&state.pool, token).await?;
            }
        }
        _ => {
            return Err(AuthError::bad_request(
                "SESSION_SELECTOR_REQUIRED",
                "Provide exactly one of sessionId or token",
            ));
        }
    }
    Ok(Json(json!({ "status": true })).into_response())
}

async fn org_list(State(state): State<AuthState>, headers: HeaderMap) -> AuthResult<Response> {
    rate_check(&state, &headers, "/organization/list")?;
    let (_s, user) = service::require_session(&state, &cookie_header(&headers)).await?;
    let orgs = repo::list_user_orgs(&state.pool, &user.id).await?;
    Ok(Json(Value::Array(orgs.iter().map(|o| o.to_json()).collect())).into_response())
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct OrgQuery {
    organization_id: Option<String>,
}

async fn org_get_full(
    State(state): State<AuthState>,
    headers: HeaderMap,
    Query(q): Query<OrgQuery>,
) -> AuthResult<Response> {
    rate_check(&state, &headers, "/organization/get-full-organization")?;
    let (session, user) = service::require_session(&state, &cookie_header(&headers)).await?;
    let org_id = q
        .organization_id
        .or(session.active_organization_id.clone())
        .ok_or_else(|| {
            AuthError::bad_request("ORGANIZATION_NOT_FOUND", "Organization not found")
        })?;
    if repo::membership_role(&state.pool, &org_id, &user.id)
        .await?
        .is_none()
    {
        return Err(AuthError::forbidden(
            "YOU_ARE_NOT_A_MEMBER_OF_THIS_ORGANIZATION",
            "You are not a member of this organization",
        ));
    }
    let org = repo::org_by_id(&state.pool, &org_id)
        .await?
        .ok_or_else(|| AuthError::not_found("ORGANIZATION_NOT_FOUND", "Organization not found"))?;
    // Better Auth get-full-organization members carry the nested
    // `user` summary (same shape as list-members); bare member
    // rows crash clients reading member.user.name.
    let members = crate::repo_org::list_members_page(&state.pool, &org_id, 1000, 0).await?;
    let mut body = org.to_json();
    if let Some(obj) = body.as_object_mut() {
        obj.insert("members".into(), Value::Array(members));
        let invitations = crate::repo_org::list_invitations(&state.pool, &org_id).await?;
        obj.insert(
            "invitations".into(),
            Value::Array(invitations.iter().map(|i| i.to_json()).collect()),
        );
    }
    Ok(Json(body).into_response())
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct SetActiveOrg {
    organization_id: Option<String>,
}

async fn org_set_active(
    State(state): State<AuthState>,
    headers: HeaderMap,
    Json(body): Json<SetActiveOrg>,
) -> AuthResult<Response> {
    let (session, user) = service::require_session(&state, &cookie_header(&headers)).await?;
    if let Some(org_id) = &body.organization_id
        && repo::membership_role(&state.pool, org_id, &user.id)
            .await?
            .is_none()
    {
        return Err(AuthError::forbidden(
            "YOU_ARE_NOT_A_MEMBER_OF_THIS_ORGANIZATION",
            "You are not a member of this organization",
        ));
    }
    repo::set_active_org(
        &state.pool,
        &session.token,
        body.organization_id.as_deref(),
        time::OffsetDateTime::now_utc(),
    )
    .await?;
    Ok(Json(json!({ "status": true })).into_response())
}

#[derive(Deserialize)]
struct EmailOtpSend {
    email: String,
    #[serde(rename = "type")]
    kind: Option<String>,
}

async fn email_otp_send(
    State(state): State<AuthState>,
    headers: HeaderMap,
    Json(body): Json<EmailOtpSend>,
) -> AuthResult<Response> {
    rate_check(&state, &headers, "/email-otp/send-verification-otp")?;
    otp::send_email_otp(
        &state,
        &body.email,
        body.kind.as_deref().unwrap_or("sign-in"),
    )
    .await?;
    Ok(Json(json!({
        "success": true,
        "delivery": "accepted",
        "resendAfterSeconds": otp::OTP_RESEND_DEDUPE_SECS,
    }))
    .into_response())
}

#[derive(Deserialize)]
struct EmailOtpSignIn {
    email: String,
    otp: String,
}

async fn email_otp_sign_in(
    State(state): State<AuthState>,
    headers: HeaderMap,
    Json(body): Json<EmailOtpSignIn>,
) -> AuthResult<Response> {
    let ip = rate_check(&state, &headers, "/sign-in/email-otp")?;
    let o = otp::sign_in_email_otp(
        &state,
        &body.email,
        &body.otp,
        &ip,
        user_agent(&headers).as_deref(),
        &cookie_header(&headers),
    )
    .await?;
    // Tenant reload diagnosis: cookie is host-only (per-origin
    // design), so sign-in Host vs Origin host decides where the
    // session cookie lands. Log hosts + cookie count only.
    tracing::info!(
        host = headers
            .get(axum::http::header::HOST)
            .and_then(|v| v.to_str().ok())
            .unwrap_or(""),
        origin = headers
            .get(axum::http::header::ORIGIN)
            .and_then(|v| v.to_str().ok())
            .unwrap_or(""),
        cookies = o.cookies.len(),
        "auth.email_otp.sign_in_ok"
    );
    Ok(outcome(o))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct PhoneOtpSend {
    phone_number: String,
}

async fn phone_otp_send(
    State(state): State<AuthState>,
    headers: HeaderMap,
    Json(body): Json<PhoneOtpSend>,
) -> AuthResult<Response> {
    rate_check(&state, &headers, "/phone-number/send-otp")?;
    let host = headers
        .get("x-forwarded-host")
        .or_else(|| headers.get("host"))
        .and_then(|v| v.to_str().ok())
        .map(|h| h.split(',').next().unwrap_or_default().trim().to_string())
        .filter(|h| !h.is_empty());
    otp::send_phone_otp(&state, &body.phone_number, host.as_deref()).await?;
    Ok(Json(json!({ "message": "OTP sent" })).into_response())
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct PhoneOtpVerify {
    phone_number: String,
    code: String,
}

async fn phone_otp_verify(
    State(state): State<AuthState>,
    headers: HeaderMap,
    Json(body): Json<PhoneOtpVerify>,
) -> AuthResult<Response> {
    let ip = rate_check(&state, &headers, "/phone-number/verify")?;
    let o = otp::verify_phone_otp(
        &state,
        &body.phone_number,
        &body.code,
        &ip,
        user_agent(&headers).as_deref(),
        &cookie_header(&headers),
    )
    .await?;
    Ok(outcome(o))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ResetRequest {
    email: String,
    /// BA redirectTo: where the mailed link lands after token
    /// validation (central page passes /auth/reset-password).
    redirect_to: Option<String>,
}

async fn request_password_reset(
    State(state): State<AuthState>,
    headers: HeaderMap,
    Json(body): Json<ResetRequest>,
) -> AuthResult<Response> {
    callback_check(&state, body.redirect_to.as_deref(), "redirectTo").await?;
    rate_check(&state, &headers, "/request-password-reset")?;
    otp::request_password_reset(&state, &body.email, body.redirect_to.as_deref()).await?;
    Ok(Json(json!({ "status": true, "message": "If this email exists in our system, check your email for the reset link" })).into_response())
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ResetPassword {
    new_password: String,
    token: Option<String>,
}

async fn reset_password(
    State(state): State<AuthState>,
    headers: HeaderMap,
    Json(body): Json<ResetPassword>,
) -> AuthResult<Response> {
    rate_check(&state, &headers, "/reset-password")?;
    let token = body
        .token
        .ok_or_else(|| AuthError::bad_request("INVALID_TOKEN", "Invalid or expired reset token"))?;
    otp::reset_password(&state, &token, &body.new_password).await?;
    Ok(Json(json!({ "status": true })).into_response())
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct EmailOtpReset {
    email: String,
    otp: String,
    password: String,
}

async fn email_otp_reset(
    State(state): State<AuthState>,
    headers: HeaderMap,
    Json(body): Json<EmailOtpReset>,
) -> AuthResult<Response> {
    rate_check(&state, &headers, "/email-otp/reset-password")?;
    otp::email_otp_reset_password(&state, &body.email, &body.otp, &body.password).await?;
    Ok(Json(json!({ "success": true })).into_response())
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ChangePassword {
    current_password: String,
    new_password: String,
    revoke_other_sessions: Option<bool>,
}

/// POST /change-password (BA): verify current, set new scrypt
/// hash, optionally revoke other sessions. Was missing -> 501
/// broke console change-password (2026-12-24 audit).
async fn change_password(
    State(state): State<AuthState>,
    headers: HeaderMap,
    Json(body): Json<ChangePassword>,
) -> AuthResult<Response> {
    form_csrf_check(&state, &headers).await?;
    rate_check(&state, &headers, "/change-password")?;
    let (session, user) = service::require_session(&state, &cookie_header(&headers)).await?;
    service::validate_user_password(&state, &user.id, Some(&body.current_password)).await?;
    if !crate::formats::password_length_ok(&body.new_password) {
        return Err(crate::errors::AuthError::bad_request(
            "PASSWORD_TOO_SHORT",
            "Password is too short",
        ));
    }
    let now = time::OffsetDateTime::now_utc();
    let hash = service::hash_password_bounded(&state, body.new_password.clone()).await?;
    repo::set_credential_password(&state.pool, &user.id, &hash, now).await?;
    if body.revoke_other_sessions.unwrap_or(false) {
        repo::delete_other_sessions(&state.pool, &user.id, &session.token).await?;
    }
    Ok(Json(json!({ "status": true })).into_response())
}

/// GET /reset-password/{token}?callbackURL= — mailed link target:
/// validate token, redirect to callback with ?token= (BA shape);
/// invalid -> callback with ?error=INVALID_TOKEN. Was 501.
async fn reset_password_link(
    State(state): State<AuthState>,
    headers: HeaderMap,
    axum::extract::Path(token): axum::extract::Path<String>,
    Query(q): Query<std::collections::HashMap<String, String>>,
) -> AuthResult<Response> {
    let callback = q
        .get("callbackURL")
        .cloned()
        .unwrap_or_else(|| "/auth/reset-password".to_string());
    callback_check(&state, Some(&callback), "callbackURL").await?;
    let identifier = crate::formats::reset_password_identifier(&token);
    let row = repo::verification_by_identifier(&state.pool, &identifier).await?;
    let valid = row
        .as_ref()
        .is_some_and(|r| r.expires_at > time::OffsetDateTime::now_utc());
    let sep = if callback.contains('?') { '&' } else { '?' };
    let location = if valid {
        format!("{callback}{sep}token={token}")
    } else {
        format!("{callback}{sep}error=INVALID_TOKEN")
    };
    let _ = headers;
    Ok((
        StatusCode::FOUND,
        [(axum::http::header::LOCATION, location)],
    )
        .into_response())
}

/// POST /email-otp/request-password-reset: send forget-password OTP.
async fn email_otp_request_reset(
    State(state): State<AuthState>,
    headers: HeaderMap,
    Json(body): Json<ResetRequest>,
) -> AuthResult<Response> {
    rate_check(&state, &headers, "/email-otp/request-password-reset")?;
    otp::send_email_otp(&state, &body.email, "forget-password").await?;
    Ok(Json(json!({ "success": true })).into_response())
}

async fn not_implemented() -> Response {
    (
        StatusCode::NOT_IMPLEMENTED,
        Json(json!({ "code": "NOT_IMPLEMENTED", "message": "Not implemented in Rust auth yet" })),
    )
        .into_response()
}

/// Liveness: process up only, no dependencies.
async fn health() -> Response {
    Json(json!({ "status": "ok", "service": "auth", "runtime": "rust" })).into_response()
}

/// Readiness: DB ping + schema flag. Wrong AUTH_DB_URL / missing
/// BA tables = 503 here, not scattered request 500s.
async fn health_ready(State(state): State<AuthState>) -> Response {
    let ping = tokio::time::timeout(
        std::time::Duration::from_secs(2),
        sqlx::query("SELECT 1").execute(&state.pool),
    )
    .await;
    let db_ok = matches!(ping, Ok(Ok(_)));
    if let Ok(Err(e)) = &ping {
        tracing::error!(error = %e, "auth readiness db ping failed");
    }
    let mut schema_ok = state.schema_ok();
    if db_ok && !schema_ok {
        match repo::verify_auth_schema(&state.pool).await {
            Ok((_db, missing)) => {
                schema_ok = missing.is_empty();
                state.set_schema_ok(schema_ok);
                if !schema_ok {
                    tracing::error!(?missing, "auth readiness schema mismatch");
                }
            }
            Err(e) => tracing::error!(error = %e, "auth readiness schema check failed"),
        }
    }
    let ok = db_ok && schema_ok;
    (
        if ok {
            StatusCode::OK
        } else {
            StatusCode::SERVICE_UNAVAILABLE
        },
        Json(json!({
            "status": if ok { "ok" } else { "error" },
            "service": "auth", "runtime": "rust",
            "checks": {
                "database": if db_ok { "ok" } else { "down" },
                "schema": if schema_ok { "ok" } else { "mismatch" },
            },
        })),
    )
        .into_response()
}

/// Global BA origin middleware + dynamic baseURL host gate for
/// `/api/better-auth/*`: unknown Host fails closed (500
/// auth_handler_error, Node server.ts); non-GET with cookies must
/// carry a trusted Origin/Referer.
async fn origin_middleware(
    State(state): State<AuthState>,
    req: axum::extract::Request,
    next: axum::middleware::Next,
) -> Response {
    let registry_hosts = state.registry.hosts().await;
    let host = req
        .headers()
        .get("host")
        .and_then(|v| v.to_str().ok())
        .map(str::to_string)
        .or_else(|| req.uri().authority().map(|a| a.to_string()));
    match host {
        Some(host) if origin::host_allowed(&state.config, &registry_hosts, &host) => {}
        other => {
            tracing::warn!(host = ?other, "auth.unknown_host");
            return (
                StatusCode::INTERNAL_SERVER_ERROR,
                Json(json!({ "error": "auth_handler_error" })),
            )
                .into_response();
        }
    }
    let method = req.method().clone();
    if method != axum::http::Method::GET
        && method != axum::http::Method::OPTIONS
        && method != axum::http::Method::HEAD
        && let Err(err) = origin::validate_origin(
            &state.config,
            &registry_hosts,
            &origin_headers(req.headers()),
            false,
        )
    {
        return err.into_response();
    }
    next.run(req).await
}

/// Full auth router.
pub fn router(state: AuthState) -> Router {
    let ba = Router::new()
        .route("/sign-in/email", post(sign_in_email))
        .route("/get-session", get(get_session))
        .route("/sign-out", post(sign_out))
        .route("/list-sessions", get(list_sessions))
        .route("/revoke-sessions", post(revoke_sessions))
        .route("/revoke-other-sessions", post(revoke_other_sessions))
        .route("/revoke-session", post(revoke_session))
        .route("/organization/list", get(org_list))
        .route("/organization/get-full-organization", get(org_get_full))
        .route("/organization/set-active", post(org_set_active))
        .route("/organization/create", post(crate::http_org::org_create))
        .route("/organization/update", post(crate::http_org::org_update))
        .route("/organization/delete", post(crate::http_org::org_delete))
        .route(
            "/organization/check-slug",
            post(crate::http_org::org_check_slug),
        )
        .route(
            "/organization/remove-member",
            post(crate::http_org::org_remove_member),
        )
        .route(
            "/organization/update-member-role",
            post(crate::http_org::org_update_member_role),
        )
        .route("/organization/leave", post(crate::http_org::org_leave))
        .route(
            "/organization/list-members",
            get(crate::http_org::org_list_members),
        )
        .route(
            "/organization/get-active-member",
            get(crate::http_org::org_get_active_member),
        )
        .route(
            "/organization/invite-member",
            post(crate::http_org_invite::org_invite_member),
        )
        .route(
            "/organization/accept-invitation",
            post(crate::http_org_invite::org_accept_invitation),
        )
        .route(
            "/organization/reject-invitation",
            post(crate::http_org_invite::org_reject_invitation),
        )
        .route(
            "/organization/cancel-invitation",
            post(crate::http_org_invite::org_cancel_invitation),
        )
        .route(
            "/organization/list-invitations",
            get(crate::http_org_invite::org_list_invitations),
        )
        .route(
            "/organization/create-role",
            post(crate::http_org_invite::org_create_role),
        )
        .route(
            "/organization/list-roles",
            get(crate::http_org_invite::org_list_roles),
        )
        .route(
            "/organization/update-role",
            post(crate::http_org_invite::org_update_role),
        )
        .route(
            "/organization/delete-role",
            post(crate::http_org_invite::org_delete_role),
        )
        .route(
            "/organization/has-permission",
            post(crate::http_org_invite::org_has_permission),
        )
        .route("/email-otp/send-verification-otp", post(email_otp_send))
        .route("/sign-in/email-otp", post(email_otp_sign_in))
        .route("/phone-number/send-otp", post(phone_otp_send))
        .route("/phone-number/verify", post(phone_otp_verify))
        .route("/request-password-reset", post(request_password_reset))
        .route("/reset-password", post(reset_password))
        .route("/reset-password/{token}", get(reset_password_link))
        .route("/change-password", post(change_password))
        .route(
            "/email-otp/request-password-reset",
            post(email_otp_request_reset),
        )
        .route("/email-otp/reset-password", post(email_otp_reset))
        .route("/sign-up/email", post(sign_up_email))
        .route("/send-verification-email", post(send_verification_email))
        .route("/verify-email", get(verify_email))
        .route("/two-factor/enable", post(two_factor_enable))
        .route("/two-factor/disable", post(two_factor_disable))
        .route("/two-factor/get-totp-uri", post(two_factor_get_totp_uri))
        .route(
            "/two-factor/generate-backup-codes",
            post(two_factor_generate_backup_codes),
        )
        .route(
            "/two-factor/backup-codes",
            get(two_factor_backup_codes_status),
        )
        .route("/two-factor/verify-totp", post(two_factor_verify_totp))
        .route(
            "/two-factor/verify-backup-code",
            post(two_factor_verify_backup_code),
        )
        .route("/sign-in/social", post(crate::http_oauth::sign_in_social))
        .route("/callback/{provider}", get(crate::http_oauth::callback))
        .route("/social/landing", get(crate::http_oauth::social_landing))
        .route("/social/error", get(crate::http_oauth::social_error))
        .route("/social/consume", get(crate::http_oauth::social_consume))
        .route(
            "/social/app-exchange",
            post(crate::http_oauth::social_app_exchange),
        )
        .route(
            "/impersonation/consume",
            get(crate::http_oauth::impersonation_consume),
        )
        .route("/change-email", post(crate::http_oauth::change_email))
        .route("/link-social", post(crate::http_account_link::link_social))
        .route(
            "/list-accounts",
            get(crate::http_account_link::list_accounts),
        )
        .route(
            "/unlink-account",
            post(crate::http_account_link::unlink_account),
        )
        .route(
            "/get-access-token",
            post(crate::http_account_link::get_access_token),
        )
        .route(
            "/refresh-token",
            post(crate::http_account_link::refresh_token),
        )
        .route("/account-info", get(crate::http_account_link::account_info))
        .route(
            "/two-factor/send-otp",
            post(crate::http_admin::two_factor_send_otp),
        )
        .route(
            "/two-factor/verify-otp",
            post(crate::http_admin::two_factor_verify_otp),
        )
        .merge(crate::http_admin::admin_router())
        .fallback(not_implemented)
        .layer(axum::middleware::from_fn_with_state(
            state.clone(),
            origin_middleware,
        ));
    Router::new()
        .route(
            "/auth/social/start",
            get(crate::http_oauth::social_start_page),
        )
        .route(
            "/auth/social/app-return",
            get(crate::http_oauth::social_app_return),
        )
        .route("/auth/two-factor", get(crate::http_oauth::two_factor_page))
        .route(
            "/auth/forgot-password",
            get(crate::http_oauth::forgot_password_page),
        )
        .route(
            "/auth/reset-password",
            get(crate::http_oauth::reset_password_page),
        )
        .nest("/api/better-auth", ba)
        .route("/internal/membership", get(internal_membership))
        .route("/internal/memberships", get(internal_memberships))
        .route("/internal/mfa/reset", post(internal_mfa_reset))
        .route(
            "/internal/mfa-policy/tenant",
            post(internal_mfa_tenant_policy),
        )
        .route(
            "/internal/impersonation/issue",
            post(internal_impersonation_issue),
        )
        .route("/health", get(health))
        .route("/health/ready", get(health_ready))
        .with_state(state)
}
