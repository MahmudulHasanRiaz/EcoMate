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

/// `AUTH_SUPERADMIN_MFA_REQUIRED` (default true, same parse as
/// auth): only an explicit `false` drops the SUPERADMIN MFA
/// requirement, so the console frontend shows the Disable
/// option instead of hiding it behind `mfaRequired`.
fn mfa_required(role: &str, env: Option<&str>) -> bool {
    role == "SUPERADMIN"
        && !matches!(
            env.map(|v| v.trim().to_lowercase()).as_deref(),
            Some("false")
        )
}

fn superadmin_mfa_required(role: &str) -> bool {
    mfa_required(
        role,
        std::env::var("AUTH_SUPERADMIN_MFA_REQUIRED")
            .ok()
            .as_deref(),
    )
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
    let row = state
        .read(&op, "auth.me.read", |conn| {
            Box::pin(async move { repo::me_by_id_or_email(conn, &id, &email).await })
        })
        .await?;
    if let Some(mut row) = row {
        if let Some(map) = row.as_object_mut() {
            map.insert("twoFactorEnabled".into(), json!(op.two_factor_enabled));
            // Console gate (live bundle): SUPERADMIN requires
            // mfaEnabled === true, else unauthenticated on reload.
            map.insert("mfaEnabled".into(), json!(op.two_factor_enabled));
            map.insert(
                "mfaRequired".into(),
                json!(superadmin_mfa_required(&op.role)),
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
    Ok(Json(json!({
        "id": op.id, "email": op.email, "name": op.name,
        "role": op.role, "platformRole": op.role, "status": "ACTIVE", "avatarKey": null,
        "twoFactorEnabled": op.two_factor_enabled,
        "mfaEnabled": op.two_factor_enabled,
        "mfaRequired": superadmin_mfa_required(&op.role),
        "lastLoginAt": null, "createdAt": null, "updatedAt": null,
    })))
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
    match row {
        Some(mut row) => {
            // Same console contract as GET /auth/me: profile
            // dialog replaces its user with this response.
            if let Some(map) = row.as_object_mut() {
                map.insert("twoFactorEnabled".into(), json!(op.two_factor_enabled));
                map.insert("mfaEnabled".into(), json!(op.two_factor_enabled));
                map.insert(
                    "mfaRequired".into(),
                    json!(superadmin_mfa_required(&op.role)),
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

#[cfg(test)]
mod tests {
    use super::mfa_required;

    #[test]
    fn mfa_required_superadmin_by_default() {
        assert!(mfa_required("SUPERADMIN", None));
        assert!(mfa_required("SUPERADMIN", Some("true")));
        assert!(mfa_required("SUPERADMIN", Some("yes")));
        assert!(!mfa_required("BILLING", None));
        assert!(!mfa_required("", None));
    }

    #[test]
    fn mfa_not_required_when_env_false() {
        assert!(!mfa_required("SUPERADMIN", Some("false")));
        assert!(!mfa_required("SUPERADMIN", Some(" False ")));
    }
}
