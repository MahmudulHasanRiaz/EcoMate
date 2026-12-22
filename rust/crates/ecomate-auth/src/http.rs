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
use subtle::ConstantTimeEq;

use crate::cookies;
use crate::errors::{AuthError, AuthResult};
use crate::otp;
use crate::repo;
use crate::service::{self, AuthState, SignInOutcome};

fn cookie_header(headers: &HeaderMap) -> String {
    headers
        .get("cookie")
        .and_then(|v| v.to_str().ok())
        .unwrap_or_default()
        .to_string()
}

fn client_ip(headers: &HeaderMap) -> String {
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

fn user_agent(headers: &HeaderMap) -> Option<String> {
    headers
        .get("user-agent")
        .and_then(|v| v.to_str().ok())
        .map(str::to_string)
}

fn with_cookies(body: Value, cookies: Vec<String>) -> Response {
    let mut res = Json(body).into_response();
    for c in cookies {
        if let Ok(v) = c.parse() {
            res.headers_mut().append("set-cookie", v);
        }
    }
    res
}

fn outcome(o: SignInOutcome) -> Response {
    with_cookies(o.body, o.cookies)
}

fn rate_check(state: &AuthState, headers: &HeaderMap, path: &str) -> AuthResult<String> {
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
}

async fn sign_in_email(
    State(state): State<AuthState>,
    headers: HeaderMap,
    Json(body): Json<SignInEmail>,
) -> AuthResult<Response> {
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
    let resolved = service::get_session(
        &state,
        &cookie_header(&headers),
        q.disable_cookie_cache.unwrap_or(false),
    )
    .await?;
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
        ],
    ))
}

async fn list_sessions(State(state): State<AuthState>, headers: HeaderMap) -> AuthResult<Response> {
    let (_s, user) = service::require_session(&state, &cookie_header(&headers)).await?;
    let sessions = repo::list_sessions(&state.pool, &user.id).await?;
    Ok(Json(Value::Array(sessions.iter().map(|s| s.to_json()).collect())).into_response())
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
struct RevokeSession {
    token: String,
}

async fn revoke_session(
    State(state): State<AuthState>,
    headers: HeaderMap,
    Json(body): Json<RevokeSession>,
) -> AuthResult<Response> {
    let (_s, user) = service::require_session(&state, &cookie_header(&headers)).await?;
    if let Some(target) = repo::session_by_token(&state.pool, &body.token).await?
        && target.user_id == user.id
    {
        repo::delete_session_by_token(&state.pool, &body.token).await?;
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
    let members = repo::list_members(&state.pool, &org_id).await?;
    let mut body = org.to_json();
    if let Some(obj) = body.as_object_mut() {
        obj.insert(
            "members".into(),
            Value::Array(members.iter().map(|m| m.to_json()).collect()),
        );
        obj.insert("invitations".into(), json!([]));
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
    Ok(Json(json!({ "success": true })).into_response())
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
    otp::send_phone_otp(&state, &body.phone_number).await?;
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
    )
    .await?;
    Ok(outcome(o))
}

#[derive(Deserialize)]
struct ResetRequest {
    email: String,
}

async fn request_password_reset(
    State(state): State<AuthState>,
    headers: HeaderMap,
    Json(body): Json<ResetRequest>,
) -> AuthResult<Response> {
    rate_check(&state, &headers, "/request-password-reset")?;
    otp::request_password_reset(&state, &body.email).await?;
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

async fn not_implemented() -> Response {
    (
        StatusCode::NOT_IMPLEMENTED,
        Json(json!({ "code": "NOT_IMPLEMENTED", "message": "Not implemented in Rust auth yet" })),
    )
        .into_response()
}

// --- internal routes (x-platform-service-token, timing-safe) ---

fn check_internal(state: &AuthState, headers: &HeaderMap) -> AuthResult<()> {
    let presented = headers
        .get("x-platform-service-token")
        .and_then(|v| v.to_str().ok())
        .unwrap_or_default();
    let expected = state.config.internal_secret.as_bytes();
    if presented.len() != expected.len() || !bool::from(presented.as_bytes().ct_eq(expected)) {
        return Err(AuthError {
            status: StatusCode::UNAUTHORIZED,
            code: "unauthorized",
            message: "unauthorized".into(),
            retry_after: None,
        });
    }
    Ok(())
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct MembershipQuery {
    organization_id: Option<String>,
    user_id: Option<String>,
}

async fn internal_membership(
    State(state): State<AuthState>,
    headers: HeaderMap,
    Query(q): Query<MembershipQuery>,
) -> AuthResult<Response> {
    check_internal(&state, &headers)?;
    let (Some(org), Some(user)) = (q.organization_id, q.user_id) else {
        return Ok((
            StatusCode::BAD_REQUEST,
            Json(json!({ "error": "organizationId_and_userId_required" })),
        )
            .into_response());
    };
    let role = repo::membership_role(&state.pool, &org, &user).await?;
    Ok(Json(json!({ "role": role })).into_response())
}

async fn internal_memberships(
    State(state): State<AuthState>,
    headers: HeaderMap,
    Query(q): Query<MembershipQuery>,
) -> AuthResult<Response> {
    check_internal(&state, &headers)?;
    let Some(org) = q.organization_id else {
        return Ok((
            StatusCode::BAD_REQUEST,
            Json(json!({ "error": "organizationId_required" })),
        )
            .into_response());
    };
    let members = repo::list_members(&state.pool, &org).await?;
    let list: Vec<Value> = members
        .iter()
        .map(|m| json!({ "userId": m.user_id, "role": m.role }))
        .collect();
    Ok(Json(json!({ "members": list })).into_response())
}

async fn health() -> Response {
    Json(json!({ "status": "ok", "service": "auth", "runtime": "rust" })).into_response()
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
        .route("/email-otp/send-verification-otp", post(email_otp_send))
        .route("/sign-in/email-otp", post(email_otp_sign_in))
        .route("/phone-number/send-otp", post(phone_otp_send))
        .route("/phone-number/verify", post(phone_otp_verify))
        .route("/request-password-reset", post(request_password_reset))
        .route("/reset-password", post(reset_password))
        .route("/email-otp/reset-password", post(email_otp_reset))
        // Honest 501 surface (later slices): sign-up, OAuth social,
        // two-factor verify/enrol, admin, handoffs, email verification.
        .route("/sign-up/email", post(not_implemented))
        .route("/sign-in/social", post(not_implemented))
        .route("/two-factor/verify-totp", post(not_implemented))
        .route("/two-factor/verify-backup-code", post(not_implemented))
        .route("/two-factor/enable", post(not_implemented))
        .route("/send-verification-email", post(not_implemented))
        .fallback(not_implemented);
    Router::new()
        .nest("/api/better-auth", ba)
        .route("/internal/membership", get(internal_membership))
        .route("/internal/memberships", get(internal_memberships))
        .route("/health", get(health))
        .route("/health/ready", get(health))
        .with_state(state)
}
