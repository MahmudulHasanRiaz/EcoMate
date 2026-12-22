//! Admin + two-factor-OTP HTTP handlers (wave 27 lane B).
//! Split from http.rs (600-line module rule).
//!
//! Edge parity (Node server.ts Q7 gate): raw `/admin/*` answers
//! 404 `{error:"not_found"}` for every endpoint except POST
//! `/admin/stop-impersonating` — the surface must not confirm it
//! exists. Handlers for the blocked endpoints are wired behind
//! [`admin_edge_gate`] so the in-process service fns in
//! `admin.rs` stay the single implementation; removing the gate
//! (a Boss decision, never a drive-by) is the only change needed
//! to expose them.

use std::collections::BTreeMap;

use axum::Json;
use axum::extract::{Query, State};
use axum::http::{HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use serde::Deserialize;
use serde_json::{Map, Value, json};

use crate::admin::{self, ListUsersQuery};
use crate::errors::{AuthError, AuthResult};
use crate::http::{cookie_header, outcome, rate_check, user_agent};
use crate::service::{self, AuthState};
use crate::two_factor_otp;

/// Q7 edge gate middleware for the `/admin` sub-router.
pub(crate) async fn admin_edge_gate(
    req: axum::extract::Request,
    next: axum::middleware::Next,
) -> Response {
    let allowed = req.method() == axum::http::Method::POST
        && req.uri().path() == "/api/better-auth/admin/stop-impersonating";
    if !allowed {
        tracing::warn!(route = %req.uri().path(), "auth.admin_blocked");
        return (StatusCode::NOT_FOUND, Json(json!({ "error": "not_found" }))).into_response();
    }
    next.run(req).await
}

async fn actor(
    state: &AuthState,
    headers: &HeaderMap,
) -> AuthResult<(crate::model::SessionRow, crate::model::UserRow)> {
    service::require_session(state, &cookie_header(headers)).await
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct UserIdBody {
    user_id: Value,
}

/// BA `z.coerce.string()` on userId fields.
fn coerce_user_id(value: &Value) -> String {
    match value {
        Value::String(s) => s.clone(),
        other => other.to_string(),
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct SetRoleBody {
    user_id: Value,
    role: Value,
}

pub(crate) async fn admin_set_role(
    State(state): State<AuthState>,
    headers: HeaderMap,
    Json(body): Json<SetRoleBody>,
) -> AuthResult<Response> {
    let (_s, user) = actor(&state, &headers).await?;
    let body = admin::set_role(&state, &user, &coerce_user_id(&body.user_id), &body.role).await?;
    Ok(Json(body).into_response())
}

#[derive(Deserialize)]
pub(crate) struct GetUserQuery {
    id: String,
}

pub(crate) async fn admin_get_user(
    State(state): State<AuthState>,
    headers: HeaderMap,
    Query(q): Query<GetUserQuery>,
) -> AuthResult<Response> {
    let (_s, user) = actor(&state, &headers).await?;
    Ok(Json(admin::get_user(&state, &user, &q.id).await?).into_response())
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ListUsersParams {
    search_value: Option<String>,
    search_field: Option<String>,
    search_operator: Option<String>,
    limit: Option<String>,
    offset: Option<String>,
    sort_by: Option<String>,
    sort_direction: Option<String>,
    filter_field: Option<String>,
    filter_value: Option<String>,
    filter_operator: Option<String>,
}

pub(crate) async fn admin_list_users(
    State(state): State<AuthState>,
    headers: HeaderMap,
    Query(q): Query<ListUsersParams>,
) -> AuthResult<Response> {
    let (_s, user) = actor(&state, &headers).await?;
    // BA: Number(limit) || undefined — 0/NaN mean "no limit".
    let num = |raw: &Option<String>| {
        raw.as_deref()
            .and_then(|v| v.parse::<i64>().ok())
            .filter(|v| *v != 0)
    };
    let query = ListUsersQuery {
        search_value: q.search_value,
        search_field: q.search_field,
        search_operator: q.search_operator,
        limit: num(&q.limit),
        offset: num(&q.offset),
        sort_by: q.sort_by,
        sort_desc: q.sort_direction.as_deref() == Some("desc"),
        filter_field: q.filter_field,
        filter_value: q.filter_value.map(Value::String),
        filter_operator: q.filter_operator,
    };
    Ok(Json(admin::list_users(&state, &user, &query).await?).into_response())
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct BanUserBody {
    user_id: Value,
    ban_reason: Option<String>,
    ban_expires_in: Option<i64>,
}

pub(crate) async fn admin_ban_user(
    State(state): State<AuthState>,
    headers: HeaderMap,
    Json(body): Json<BanUserBody>,
) -> AuthResult<Response> {
    let (_s, user) = actor(&state, &headers).await?;
    let body = admin::ban_user(
        &state,
        &user,
        &coerce_user_id(&body.user_id),
        body.ban_reason.as_deref(),
        body.ban_expires_in,
    )
    .await?;
    Ok(Json(body).into_response())
}

pub(crate) async fn admin_unban_user(
    State(state): State<AuthState>,
    headers: HeaderMap,
    Json(body): Json<UserIdBody>,
) -> AuthResult<Response> {
    let (_s, user) = actor(&state, &headers).await?;
    Ok(
        Json(admin::unban_user(&state, &user, &coerce_user_id(&body.user_id)).await?)
            .into_response(),
    )
}

pub(crate) async fn admin_impersonate_user(
    State(state): State<AuthState>,
    headers: HeaderMap,
    Json(body): Json<UserIdBody>,
) -> AuthResult<Response> {
    let ip = crate::http::client_ip(&headers);
    let (session, user) = actor(&state, &headers).await?;
    let o = admin::impersonate_user(
        &state,
        &session,
        &user,
        &coerce_user_id(&body.user_id),
        &cookie_header(&headers),
        &ip,
        user_agent(&headers).as_deref(),
    )
    .await?;
    Ok(outcome(o))
}

/// The one raw admin endpoint Node exposes (tenant-host browsers).
pub(crate) async fn admin_stop_impersonating(
    State(state): State<AuthState>,
    headers: HeaderMap,
) -> AuthResult<Response> {
    rate_check(&state, &headers, "/admin/stop-impersonating")?;
    let o = admin::stop_impersonating(&state, &cookie_header(&headers)).await?;
    Ok(outcome(o))
}

pub(crate) async fn admin_remove_user(
    State(state): State<AuthState>,
    headers: HeaderMap,
    Json(body): Json<UserIdBody>,
) -> AuthResult<Response> {
    let (_s, user) = actor(&state, &headers).await?;
    Ok(
        Json(admin::remove_user(&state, &user, &coerce_user_id(&body.user_id)).await?)
            .into_response(),
    )
}

pub(crate) async fn admin_list_user_sessions(
    State(state): State<AuthState>,
    headers: HeaderMap,
    Json(body): Json<UserIdBody>,
) -> AuthResult<Response> {
    let (_s, user) = actor(&state, &headers).await?;
    Ok(
        Json(admin::list_user_sessions(&state, &user, &coerce_user_id(&body.user_id)).await?)
            .into_response(),
    )
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct RevokeUserSessionBody {
    session_token: String,
}

pub(crate) async fn admin_revoke_user_session(
    State(state): State<AuthState>,
    headers: HeaderMap,
    Json(body): Json<RevokeUserSessionBody>,
) -> AuthResult<Response> {
    let (_s, user) = actor(&state, &headers).await?;
    Ok(Json(admin::revoke_user_session(&state, &user, &body.session_token).await?).into_response())
}

pub(crate) async fn admin_revoke_user_sessions(
    State(state): State<AuthState>,
    headers: HeaderMap,
    Json(body): Json<UserIdBody>,
) -> AuthResult<Response> {
    let (_s, user) = actor(&state, &headers).await?;
    Ok(
        Json(admin::revoke_user_sessions(&state, &user, &coerce_user_id(&body.user_id)).await?)
            .into_response(),
    )
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct SetUserPasswordBody {
    new_password: String,
    user_id: Value,
}

pub(crate) async fn admin_set_user_password(
    State(state): State<AuthState>,
    headers: HeaderMap,
    Json(body): Json<SetUserPasswordBody>,
) -> AuthResult<Response> {
    let (_s, user) = actor(&state, &headers).await?;
    if body.new_password.is_empty() || coerce_user_id(&body.user_id).is_empty() {
        return Err(AuthError::bad_request(
            "VALIDATION_ERROR",
            "Validation Error",
        ));
    }
    Ok(Json(
        admin::set_user_password(
            &state,
            &user,
            &coerce_user_id(&body.user_id),
            &body.new_password,
        )
        .await?,
    )
    .into_response())
}

#[derive(Deserialize)]
pub(crate) struct CreateUserBody {
    email: String,
    password: Option<String>,
    name: String,
    role: Option<Value>,
    data: Option<Map<String, Value>>,
}

pub(crate) async fn admin_create_user(
    State(state): State<AuthState>,
    headers: HeaderMap,
    Json(body): Json<CreateUserBody>,
) -> AuthResult<Response> {
    // HTTP create-user requires a session (BA headers rule).
    let session_user = actor(&state, &headers).await.ok().map(|(_s, user)| user);
    let body = admin::create_user(
        &state,
        session_user.as_ref(),
        true,
        &body.email,
        body.password.as_deref(),
        &body.name,
        body.role.as_ref(),
        body.data.as_ref(),
    )
    .await?;
    Ok(Json(body).into_response())
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct UpdateUserBody {
    user_id: Value,
    data: Map<String, Value>,
}

pub(crate) async fn admin_update_user(
    State(state): State<AuthState>,
    headers: HeaderMap,
    Json(body): Json<UpdateUserBody>,
) -> AuthResult<Response> {
    let (_s, user) = actor(&state, &headers).await?;
    Ok(
        Json(admin::update_user(&state, &user, &coerce_user_id(&body.user_id), &body.data).await?)
            .into_response(),
    )
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct HasPermissionBody {
    user_id: Option<Value>,
    role: Option<String>,
    permissions: Option<BTreeMap<String, Vec<String>>>,
    // Singular form passes BA zod xor, then fails the
    // `!ctx.body.permissions` check in the handler — accepted
    // here only to reach that same error.
    #[allow(dead_code)]
    permission: Option<BTreeMap<String, Vec<String>>>,
}

pub(crate) async fn admin_has_permission(
    State(state): State<AuthState>,
    headers: HeaderMap,
    Json(body): Json<HasPermissionBody>,
) -> AuthResult<Response> {
    let session_user = actor(&state, &headers).await.ok().map(|(_s, user)| user);
    let user_id = body.user_id.as_ref().map(coerce_user_id);
    let body = admin::user_has_permission(
        &state,
        session_user.as_ref(),
        true,
        user_id.as_deref(),
        body.role.as_deref(),
        body.permissions.as_ref(),
    )
    .await?;
    Ok(Json(body).into_response())
}

/// POST /two-factor/send-otp — otpOptions unset → parity 400,
/// before any session check (BA order). Body is optional in BA.
pub(crate) async fn two_factor_send_otp(
    State(state): State<AuthState>,
    headers: HeaderMap,
) -> AuthResult<Response> {
    rate_check(&state, &headers, "/two-factor/send-otp")?;
    Ok(Json(two_factor_otp::send_otp()?).into_response())
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct TwoFactorVerifyOtpBody {
    code: String,
    trust_device: Option<bool>,
}

pub(crate) async fn two_factor_verify_otp(
    State(state): State<AuthState>,
    headers: HeaderMap,
    Json(body): Json<TwoFactorVerifyOtpBody>,
) -> AuthResult<Response> {
    let ip = rate_check(&state, &headers, "/two-factor/verify-otp")?;
    let o = two_factor_otp::verify_otp(
        &state,
        &cookie_header(&headers),
        &body.code,
        body.trust_device.unwrap_or(false),
        &ip,
        user_agent(&headers).as_deref(),
    )
    .await?;
    Ok(outcome(o))
}

/// Admin sub-router, merged into the BA router behind the Q7
/// edge gate (only stop-impersonating is HTTP-reachable).
pub(crate) fn admin_router() -> axum::Router<AuthState> {
    use axum::routing::{get, post};
    axum::Router::new()
        .route("/admin/list-users", get(admin_list_users))
        .route("/admin/get-user", get(admin_get_user))
        .route("/admin/set-role", post(admin_set_role))
        .route("/admin/ban-user", post(admin_ban_user))
        .route("/admin/unban-user", post(admin_unban_user))
        .route("/admin/impersonate-user", post(admin_impersonate_user))
        .route("/admin/stop-impersonating", post(admin_stop_impersonating))
        .route("/admin/remove-user", post(admin_remove_user))
        .route("/admin/list-user-sessions", post(admin_list_user_sessions))
        .route(
            "/admin/revoke-user-session",
            post(admin_revoke_user_session),
        )
        .route(
            "/admin/revoke-user-sessions",
            post(admin_revoke_user_sessions),
        )
        .route("/admin/set-user-password", post(admin_set_user_password))
        .route("/admin/create-user", post(admin_create_user))
        .route("/admin/update-user", post(admin_update_user))
        .route("/admin/has-permission", post(admin_has_permission))
        .layer(axum::middleware::from_fn(admin_edge_gate))
}
