//! Auth-me handlers. Own profile reads/writes are real
//! "PlatformUser" SQL; logout + change-password delegate to
//! central Better Auth with the operator's session cookie
//! (verify+hash happen there via its scrypt/bcrypt helpers —
//! never a local hash, secrets never logged or returned).
//! Missing cookie / upstream 501 = named conditional 501.

use std::time::Duration;

use axum::Json;
use axum::extract::{Extension, State};
use axum::http::{HeaderMap, HeaderValue, StatusCode, header};
use axum::response::{IntoResponse, Response};
use ecomate_core::error::HttpError;
use serde_json::{Value, json};

use ecomate_core::mfa_policy::{
    MfaPolicy, PlatformMfaPolicy, effective_platform_policy, gate_blocks, setup_prompt,
    superadmin_env_required,
};

use super::dto::{parse_change_password, parse_me_patch};
use super::repo;
use crate::error::{ApiError, HandlerResult};
use crate::operator::OperatorContext;
use crate::state::PlatformState;

fn operator(ctx: &Option<Extension<OperatorContext>>) -> Result<OperatorContext, ApiError> {
    ctx.as_ref()
        .map(|Extension(o)| o.clone())
        .ok_or_else(|| ApiError(HttpError::unauthorized("Unauthorized")))
}

fn seam(what: &str) -> ApiError {
    ApiError(HttpError::new(
        501,
        format!("{what} seam is not wired in Rust (conditional 501; no partial write)"),
    ))
}

/// MFA contract fields for one operator: effective policy from
/// the stored platform policy + env kill switch. `mfaRequired`
/// is the compat bool (effective == required); `mfaSetupPrompt`
/// follows the prompt matrix (required always, optional for
/// platform roles, disabled never, env-off SUPERADMIN never).
#[cfg(test)]
fn mfa_fields(policy: &PlatformMfaPolicy, role: &str, enrolled: bool) -> Value {
    mfa_fields_at(policy, role, enrolled, false, now_unix())
}

fn now_unix() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0)
}

/// Gate semantics (Boss no-lockout rule): required + not
/// enrolled = enrolment prompt immediately; hard gate only
/// after an explicit policy write + graceDays, and even then
/// me/logout/sessions/policy stay reachable (gate allowlist).
/// Env kill switch softens SUPERADMIN to optional with NO
/// prompt. Fields report stored (Settings truth) and effective
/// (gate truth) separately so profile never contradicts
/// Settings; `mfaSetupPrompt` follows the effective matrix
/// only — a stored-required/env-suppressed superadmin is
/// neither prompted nor blocked.
fn mfa_fields_at(
    policy: &PlatformMfaPolicy,
    role: &str,
    enrolled: bool,
    impersonated: bool,
    now: i64,
) -> Value {
    // Role casing must never silently downgrade the policy
    // (unknown role -> optional in for_platform_role).
    let role = role.trim().to_ascii_uppercase();
    let env_required = superadmin_env_required(
        std::env::var("AUTH_SUPERADMIN_MFA_REQUIRED")
            .ok()
            .as_deref(),
    );
    let stored = policy.for_platform_role(&role);
    let effective = effective_platform_policy(policy, &role, env_required);
    let env_suppressed = role == "SUPERADMIN" && !env_required;
    let grace_ends_at = policy
        .updated_at
        .map(|ts| ts.saturating_add(policy.grace_days.max(0).saturating_mul(86_400)));
    json!({
        "mfaPolicy": stored.as_str(),
        "mfaPolicyStored": stored.as_str(),
        "mfaPolicyEffective": effective.as_str(),
        "mfaEnvSuppressed": env_suppressed,
        "mfaRequired": effective == MfaPolicy::Required,
        "mfaEnabled": enrolled,
        "twoFactorEnabled": enrolled,
        "mfaSetupPrompt": setup_prompt(effective, enrolled, true, env_suppressed),
        "mfaGraceDays": policy.grace_days,
        "mfaGraceEndsAt": grace_ends_at,
        "mfaGateBlocks": gate_blocks(
            effective,
            enrolled,
            policy.updated_at,
            policy.grace_days,
            now,
            impersonated,
        ),
    })
}

fn insert_mfa_fields(map: &mut serde_json::Map<String, Value>, fields: Value) {
    if let Value::Object(fields) = fields {
        for (k, v) in fields {
            map.insert(k, v);
        }
    }
}

fn auth_base() -> String {
    std::env::var("AUTH_INTERNAL_URL")
        .ok()
        .filter(|v| !v.is_empty())
        .or_else(|| {
            std::env::var("AUTH_SERVICE_URL")
                .ok()
                .filter(|v| !v.is_empty())
        })
        .unwrap_or_else(|| "http://auth:4200".to_string())
        .trim_end_matches('/')
        .to_string()
}

/// POST to central Better Auth with the operator cookie/host/
/// origin forwarded verbatim (impersonation-leg pattern).
/// Returns (status, json body, set-cookie values).
async fn central_post(
    path: &str,
    headers: &HeaderMap,
    body: Value,
) -> Result<(u16, Value, Vec<String>), ApiError> {
    let cookie = headers
        .get(header::COOKIE)
        .and_then(|v| v.to_str().ok())
        .filter(|v| !v.is_empty())
        .ok_or_else(|| seam("central Better Auth session cookie"))?;
    let client = reqwest::Client::builder()
        .timeout(Duration::from_millis(10_000))
        .build()
        .map_err(|_| ApiError(HttpError::new(503, "Central auth service unavailable")))?;
    let mut req = client
        .post(format!("{}{path}", auth_base()))
        .header(header::COOKIE, cookie)
        .header(header::ACCEPT, "application/json")
        .json(&body);
    for name in [header::HOST, header::ORIGIN] {
        if let Some(value) = headers.get(&name).and_then(|v| v.to_str().ok()) {
            req = req.header(name, value);
        }
    }
    if let Some(secret) = crate::proxy::internal_secret() {
        req = req.header("x-platform-service-token", secret);
    }
    let resp = req.send().await.map_err(|e| {
        // Transport text carries the URL only, never the body.
        ApiError(HttpError::new(
            503,
            format!("Central auth service unavailable: {e}"),
        ))
    })?;
    let status = resp.status().as_u16();
    let cookies: Vec<String> = resp
        .headers()
        .get_all(header::SET_COOKIE)
        .iter()
        .filter_map(|v| v.to_str().ok().map(str::to_string))
        .collect();
    let body: Value = resp.json().await.unwrap_or(Value::Null);
    Ok((status, body, cookies))
}

/// GET central Better Auth with operator cookie forwarded.
async fn central_get(
    path: &str,
    headers: &HeaderMap,
) -> Result<(u16, Value, Vec<String>), ApiError> {
    let cookie = headers
        .get(header::COOKIE)
        .and_then(|v| v.to_str().ok())
        .filter(|v| !v.is_empty())
        .ok_or_else(|| seam("central Better Auth session cookie"))?;
    let client = reqwest::Client::builder()
        .timeout(Duration::from_millis(10_000))
        .build()
        .map_err(|_| ApiError(HttpError::new(503, "Central auth service unavailable")))?;
    let mut req = client
        .get(format!("{}{path}", auth_base()))
        .header(header::COOKIE, cookie)
        .header(header::ACCEPT, "application/json");
    for name in [header::HOST, header::ORIGIN] {
        if let Some(value) = headers.get(&name).and_then(|v| v.to_str().ok()) {
            req = req.header(name, value);
        }
    }
    if let Some(secret) = crate::proxy::internal_secret() {
        req = req.header("x-platform-service-token", secret);
    }
    let resp = req.send().await.map_err(|e| {
        ApiError(HttpError::new(
            503,
            format!("Central auth service unavailable: {e}"),
        ))
    })?;
    let status = resp.status().as_u16();
    let body: Value = resp.json().await.unwrap_or(Value::Null);
    Ok((status, body, Vec::new()))
}

/// Map a central-auth outcome to the platform response. Upstream
/// 501 stays a named conditional 501; 4xx messages forward
/// (message field only); 5xx is a 503, never a fake success.
fn central_response(
    what: &str,
    status: u16,
    body: Value,
    cookies: Vec<String>,
) -> Result<Response, ApiError> {
    if (200..300).contains(&status) {
        let payload = if body.is_object() {
            body
        } else {
            json!({ "success": true })
        };
        let mut response = (StatusCode::OK, Json(payload)).into_response();
        for cookie in cookies {
            if let Ok(value) = HeaderValue::from_str(&cookie) {
                response.headers_mut().append(header::SET_COOKIE, value);
            }
        }
        return Ok(response);
    }
    if status == 501 {
        return Err(seam(&format!("central Better Auth {what} endpoint")));
    }
    if (400..500).contains(&status) {
        let message = body["message"]
            .as_str()
            .unwrap_or("Central auth rejected the request")
            .to_string();
        return Err(ApiError(HttpError::new(status, message)));
    }
    Err(ApiError(HttpError::new(
        503,
        format!("Central auth service error (HTTP {status})"),
    )))
}

/// GET /api/auth/me: any authenticated operator incl. READONLY.
/// Real PlatformUser row; central-only operators (no row yet)
/// get the id/role shape the session proved.
pub async fn me(
    State(state): State<PlatformState>,
    headers: HeaderMap,
    ctx: Option<Extension<OperatorContext>>,
) -> HandlerResult {
    let host = headers
        .get(header::HOST)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("")
        .to_string();
    let op = match operator(&ctx) {
        Ok(op) => op,
        Err(e) => {
            tracing::info!(host = %host, status = 401, role_present = false, "saas.auth_me");
            return Err(e);
        }
    };
    // Central ids are 32-char alphanumeric, not uuids: query
    // for every operator (repo binds id::text). The old UUID
    // gate returned a bare {id, role} for every real operator
    // and crashed the console shell/overview (2026-12-24).
    let id = op.id.clone();
    let email = op.email.clone();
    // Write tx: stamps lastLoginAt (throttled in repo) so the
    // profile last-login is truthful; purpose ends .read so the
    // central audit writer does not log every profile fetch.
    let row = state
        .write(&op, "auth.me.read", |conn| {
            Box::pin(async move { repo::touch_last_login(conn, &id, &email).await })
        })
        .await?;
    let policy = crate::settings::mfa::load_policy(&state, &op).await?;
    if let Some(mut row) = row {
        if let Some(map) = row.as_object_mut() {
            insert_mfa_fields(
                map,
                mfa_fields_at(
                    &policy,
                    &op.role,
                    op.two_factor_enabled,
                    op.impersonated,
                    now_unix(),
                ),
            );
            // Shell renders initials/avatar from name/email:
            // never null (session values are the fallback).
            for (key, fallback) in [("name", &op.name), ("email", &op.email)] {
                if !matches!(map.get(key), Some(Value::String(v)) if !v.is_empty()) {
                    map.insert(key.into(), json!(fallback));
                }
            }
            if !matches!(map.get("role"), Some(Value::String(v)) if !v.is_empty()) {
                map.insert("role".into(), json!(op.role));
            }
            if !matches!(map.get("status"), Some(Value::String(v)) if !v.is_empty()) {
                map.insert("status".into(), json!("ACTIVE"));
            }
            // Console shell may gate on platformRole (central
            // user field name) rather than role: mirror it.
            let role = map.get("role").cloned().unwrap_or_else(|| json!(op.role));
            map.insert("platformRole".into(), role);
        }
        tracing::info!(host = %host, status = 200, role_present = !op.role.is_empty(), row = true, "saas.auth_me");
        return Ok(Json(row));
    }
    tracing::info!(host = %host, status = 200, role_present = !op.role.is_empty(), row = false, "saas.auth_me");
    // Central-only operator (no PlatformUser row yet): full
    // shape from the session, never bare {id, role}.
    let mut shape = json!({
        "id": op.id, "email": op.email, "name": op.name,
        "role": op.role, "platformRole": op.role, "status": "ACTIVE", "avatarKey": null,
        "twoFactorEnabled": op.two_factor_enabled,
        "mfaEnabled": op.two_factor_enabled,
        "lastLoginAt": null, "createdAt": null, "updatedAt": null,
    });
    if let Some(map) = shape.as_object_mut() {
        insert_mfa_fields(
            map,
            mfa_fields_at(
                &policy,
                &op.role,
                op.two_factor_enabled,
                op.impersonated,
                now_unix(),
            ),
        );
    }
    Ok(Json(shape))
}

/// PATCH /api/auth/me: own name/avatarKey (audit write tx).
/// Email change is central-owned and refused loudly.
pub async fn update_me(
    State(state): State<PlatformState>,
    ctx: Option<Extension<OperatorContext>>,
    Json(body): Json<Value>,
) -> HandlerResult {
    let op = operator(&ctx)?;
    let patch = parse_me_patch(&body)?;
    if let Some(email) = body.get("email").and_then(Value::as_str) {
        let id = op.id.clone();
        let current = state
            .read(&op, "auth.me.read", |conn| {
                Box::pin(async move { repo::me_by_id(conn, &id).await })
            })
            .await?;
        let current_email = current
            .as_ref()
            .and_then(|r| r["email"].as_str())
            .unwrap_or_default();
        if !email.eq_ignore_ascii_case(current_email) {
            return Err(super::dto::bad(
                "email cannot be changed here; central auth owns it",
            ));
        }
    }
    let id = op.id.clone();
    let email = op.email.clone();
    let row = state
        .write(&op, "auth.me.write", |conn| {
            Box::pin(async move { repo::update_me(conn, &id, &email, &patch).await })
        })
        .await?;
    let policy = crate::settings::mfa::load_policy(&state, &op).await?;
    match row {
        Some(mut row) => {
            // Same console contract as GET /auth/me: profile
            // dialog replaces its user with this response.
            if let Some(map) = row.as_object_mut() {
                insert_mfa_fields(
                    map,
                    mfa_fields_at(
                        &policy,
                        &op.role,
                        op.two_factor_enabled,
                        op.impersonated,
                        now_unix(),
                    ),
                );
                map.insert("platformRole".into(), json!(op.role));
                for (key, fallback) in [("name", &op.name), ("email", &op.email)] {
                    if !matches!(map.get(key), Some(Value::String(v)) if !v.is_empty()) {
                        map.insert(key.into(), json!(fallback));
                    }
                }
                if !matches!(map.get("status"), Some(Value::String(v)) if !v.is_empty()) {
                    map.insert("status".into(), json!("ACTIVE"));
                }
            }
            Ok(Json(row))
        }
        None => Err(seam("PlatformUser row for central-only operator")),
    }
}

/// POST /api/auth/logout: central sign-out (revokes the session
/// server-side, forwards cookie clearing).
pub async fn logout(
    ctx: Option<Extension<OperatorContext>>,
    headers: HeaderMap,
) -> Result<Response, ApiError> {
    let _op = operator(&ctx)?;
    let (status, body, cookies) =
        central_post("/api/better-auth/sign-out", &headers, json!({})).await?;
    central_response("sign-out", status, body, cookies)
}

/// POST /api/auth/change-password: DTO validated locally,
/// current-password verify + new-password hash in central
/// Better Auth. Password values travel only in that request
/// body; they are never logged or returned.
pub async fn change_password(
    ctx: Option<Extension<OperatorContext>>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Result<Response, ApiError> {
    let _op = operator(&ctx)?;
    let dto = parse_change_password(&body)?;
    let payload = json!({
        "currentPassword": dto.current,
        "newPassword": dto.new,
        "revokeOtherSessions": dto.revoke_other_sessions,
    });
    let (status, body, cookies) =
        central_post("/api/better-auth/change-password", &headers, payload).await?;
    central_response("change-password", status, body, cookies)
}

/// GET /api/auth/me/sessions — own central sessions (tokens
/// stripped by auth service), proxied with the operator cookie.
pub async fn my_sessions(
    headers: HeaderMap,
    ctx: Option<Extension<OperatorContext>>,
) -> HandlerResult {
    let _op = operator(&ctx)?;
    let (status, body, _cookies) = central_get("/api/better-auth/list-sessions", &headers).await?;
    if !(200..300).contains(&status) {
        return Err(ApiError(HttpError::new(
            if status >= 500 { 503 } else { status },
            "Could not load sessions",
        )));
    }
    // Defence in depth: strip tokens here too, so a central
    // regression can never leak a session token to the console.
    let mut sessions = if body.is_array() { body } else { json!([]) };
    if let Some(rows) = sessions.as_array_mut() {
        for row in rows {
            if let Some(obj) = row.as_object_mut() {
                obj.remove("token");
            }
        }
    }
    Ok(Json(json!({ "sessions": sessions })))
}

/// POST /api/auth/me/sessions/revoke-others — revoke every
/// other central session, keep the current one.
pub async fn revoke_other_sessions(
    headers: HeaderMap,
    ctx: Option<Extension<OperatorContext>>,
) -> HandlerResult {
    let _op = operator(&ctx)?;
    let (status, body, cookies) = central_post(
        "/api/better-auth/revoke-other-sessions",
        &headers,
        json!({}),
    )
    .await?;
    let response = central_response("revoke-other-sessions", status, body, cookies)?;
    Ok(Json(
        json!({ "revoked": true, "status": response.status().as_u16() }),
    ))
}

/// POST /api/auth/me/sessions/revoke — revoke ONE central
/// session by id: `{sessionId}`. The id comes from GET sessions
/// (tokens are stripped there and never accepted or returned
/// here); central enforces ownership in SQL.
pub async fn revoke_session(
    headers: HeaderMap,
    ctx: Option<Extension<OperatorContext>>,
    Json(body): Json<Value>,
) -> HandlerResult {
    let _op = operator(&ctx)?;
    let session_id = body
        .get("sessionId")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|v| !v.is_empty() && v.len() <= 128)
        .ok_or_else(|| ApiError(HttpError::bad_request("sessionId is required")))?;
    let (status, body, cookies) = central_post(
        "/api/better-auth/revoke-session",
        &headers,
        json!({ "sessionId": session_id }),
    )
    .await?;
    let response = central_response("revoke-session", status, body, cookies)?;
    Ok(Json(
        json!({ "revoked": true, "status": response.status().as_u16() }),
    ))
}

/// GET /api/auth/me/notifications — no notification table exists
/// in the platform DB and Rust runs no platform migrations (the
/// DB is pre-existing; DDL ships with the Node/Prisma side), so
/// inventing a table here would break deploy. A derived feed
/// (AuditLog/leads/jobs) was rejected: no per-operator read
/// state exists, so unreadCount could never clear, and AuditLog
/// rows are operator data a READONLY profile must not receive.
/// Design when DDL lands: `PlatformNotification(id, operatorId,
/// kind, title, body, entity, entityId, readAt, createdAt)` +
/// index (operatorId, readAt, createdAt); producers = audit
/// same-tx writer (tenant/billing events), lead capture, job
/// failure; endpoints GET (this contract), POST /{id}/read,
/// POST /read-all; only then flip `supported:true`.
/// `supported:false` lets the bell/panel hide (absent = hidden)
/// instead of faking rows.
pub async fn my_notifications(ctx: Option<Extension<OperatorContext>>) -> HandlerResult {
    let _op = operator(&ctx)?;
    Ok(Json(json!({
        "notifications": [],
        "unreadCount": 0,
        "supported": false,
    })))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn mfa_fields_default_policy_required() {
        // Env may be set in the test environment; only assert
        // shape invariants that hold either way for BILLING.
        let fields = mfa_fields(&PlatformMfaPolicy::default(), "BILLING", false);
        assert_eq!(fields["mfaPolicy"], "required");
        assert_eq!(fields["mfaRequired"], true);
        assert_eq!(fields["mfaSetupPrompt"], true);
        assert_eq!(fields["mfaEnabled"], false);
        let enrolled = mfa_fields(&PlatformMfaPolicy::default(), "BILLING", true);
        assert_eq!(enrolled["mfaSetupPrompt"], false);
        assert_eq!(enrolled["twoFactorEnabled"], true);
    }

    #[test]
    fn mfa_fields_unwritten_default_prompts_never_blocks() {
        // Default policy: required, never written (updated_at
        // None) -> prompt, but the gate must not block a current
        // operator. BILLING is env-switch independent.
        let fields = mfa_fields_at(
            &PlatformMfaPolicy::default(),
            "BILLING",
            false,
            false,
            1_800_000_000,
        );
        assert_eq!(fields["mfaSetupPrompt"], true);
        assert_eq!(fields["mfaGateBlocks"], false);
        assert_eq!(fields["mfaGraceEndsAt"], Value::Null);
        // Explicit write + grace expiry is the only blocking path.
        let mut written = PlatformMfaPolicy {
            updated_at: Some(1_800_000_000 - 8 * 86_400),
            ..Default::default()
        };
        let fields = mfa_fields_at(&written, "BILLING", false, false, 1_800_000_000);
        assert_eq!(fields["mfaGateBlocks"], true);
        // Within grace: prompt only.
        written.updated_at = Some(1_800_000_000);
        let fields = mfa_fields_at(&written, "BILLING", false, false, 1_800_000_000);
        assert_eq!(fields["mfaGateBlocks"], false);
        assert_eq!(fields["mfaSetupPrompt"], true);
    }

    #[test]
    fn mfa_fields_disabled_never_prompts() {
        let mut policy = PlatformMfaPolicy::default();
        policy.platform[3] = MfaPolicy::Disabled; // READONLY
        let fields = mfa_fields(&policy, "READONLY", false);
        assert_eq!(fields["mfaPolicy"], "disabled");
        assert_eq!(fields["mfaRequired"], false);
        assert_eq!(fields["mfaSetupPrompt"], false);
    }
}
