//! Operators write handlers (wave 24 lane B). Node:
//! platform-api users.controller/service (main). Central Better
//! Auth legs (create/delete/reset-password/mfa/sessions/accept,
//! role-sync + session-revoke on update) have no Rust seam in
//! PlatformState: guards run first, then a named conditional
//! 501 BEFORE any write — never a partial/fake success. Invite
//! mail failure is non-fatal in Node (invite kept, acceptUrl
//! returned), so invite is fully implemented with
//! delivered=false + named deliveryError.

use axum::Json;
use axum::extract::{Extension, Path, State};
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use ecomate_core::error::HttpError;
use serde_json::{Value, json};
use uuid::Uuid;

use super::dto::{
    bad, conflict, parse_accept, parse_create, parse_invite, parse_reset_mfa, parse_update, seam,
};
use super::repo_write;
use crate::error::{ApiError, HandlerResult};
use crate::operator::{OperatorContext, require_roles};
use crate::state::PlatformState;

const CENTRAL: &str = "central Better Auth (CentralAuthClient)";

fn superadmin(ctx: &Option<Extension<OperatorContext>>) -> Result<OperatorContext, ApiError> {
    require_roles(ctx, &["SUPERADMIN"])
}

fn created(v: Value) -> Response {
    (StatusCode::CREATED, Json(v)).into_response()
}

/// POST /api/users (SUPERADMIN, 201) — existence guard, then
/// central-create seam (id = central id invariant).
pub async fn create_user(
    State(state): State<PlatformState>,
    ctx: Option<Extension<OperatorContext>>,
    Json(body): Json<Value>,
) -> Result<Response, ApiError> {
    let op = superadmin(&ctx)?;
    let dto = parse_create(&body)?;
    let email = dto.email.clone();
    let exists = state
        .read(&op, "users.create.write", |conn| {
            Box::pin(async move { repo_write::exists_by_email(conn, &email).await })
        })
        .await?;
    if exists {
        return Err(conflict("A platform user with this email exists"));
    }
    let _ = (dto.name, dto.role);
    Err(seam(&format!("{CENTRAL} createCentralUser+roleSync")))
}

/// PATCH /api/users/{id} (SUPERADMIN). Name / no-op patches are
/// fully written; role change or disable needs central sync.
pub async fn update_user(
    State(state): State<PlatformState>,
    ctx: Option<Extension<OperatorContext>>,
    Path(id): Path<String>,
    Json(body): Json<Value>,
) -> HandlerResult {
    let op = superadmin(&ctx)?;
    let dto = parse_update(&body)?;
    let actor = op.id.clone();
    let dto2 = super::dto::UpdateUser {
        name: dto.name.clone(),
        role: dto.role.clone(),
        status: dto.status.clone(),
    };
    let id2 = id.clone();
    let needs_sync = state
        .read(&op, "users.write", |conn| {
            Box::pin(async move { repo_write::update_precheck(conn, &id2, &actor, &dto2).await })
        })
        .await?;
    if needs_sync {
        return Err(seam(&format!(
            "{CENTRAL} roleSync/revokeAllSessions on operator update"
        )));
    }
    let actor = op.id.clone();
    let user = state
        .write(&op, "users.write", |conn| {
            Box::pin(async move { repo_write::update_user(conn, &id, &actor, &dto).await })
        })
        .await?;
    Ok(Json(user))
}

/// DELETE /api/users/{id} (SUPERADMIN) — guards, then central
/// delete seam (central-first ordering in Node).
pub async fn delete_user(
    State(state): State<PlatformState>,
    ctx: Option<Extension<OperatorContext>>,
    Path(id): Path<String>,
) -> HandlerResult {
    let op = superadmin(&ctx)?;
    let id2 = id.clone();
    let status = state
        .read(&op, "users.read", |conn| {
            Box::pin(async move { repo_write::delete_guard(conn, &id2).await })
        })
        .await?;
    let Some(status) = status else {
        return Err(ApiError(HttpError::not_found("Platform user not found")));
    };
    if id == op.id {
        return Err(bad("You cannot delete your own account"));
    }
    if status != "DISABLED" {
        return Err(conflict("Disable the account first, then delete it"));
    }
    Err(seam(&format!("{CENTRAL} deleteCentralUser")))
}

/// POST /api/users/{id}/reset-password (200) — guards, then seam.
pub async fn reset_password(
    State(state): State<PlatformState>,
    ctx: Option<Extension<OperatorContext>>,
    Path(id): Path<String>,
) -> HandlerResult {
    let op = superadmin(&ctx)?;
    let id2 = id.clone();
    let exists = state
        .read(&op, "users.password.write", |conn| {
            Box::pin(async move { repo_write::exists_by_id(conn, &id2).await })
        })
        .await?;
    if !exists {
        return Err(ApiError(HttpError::not_found("Platform user not found")));
    }
    if id == op.id {
        return Err(bad("Use change-password for your own account"));
    }
    Err(seam(&format!(
        "{CENTRAL} updateCentralUser(password)+revokeAllSessions"
    )))
}

/// POST /api/users/{id}/mfa/reset (200) — SUPERADMIN, not self,
/// not impersonated. Central leg: auth service-token endpoint
/// deletes the twoFactor row, clears twoFactorEnabled, revokes
/// every session and emails the user. Audited via the platform
/// write tx (intent before the central call, completion after);
/// a central failure surfaces as 503, never a fake success.
pub async fn reset_mfa(
    State(state): State<PlatformState>,
    ctx: Option<Extension<OperatorContext>>,
    Path(id): Path<String>,
    Json(body): Json<Value>,
) -> HandlerResult {
    let op = superadmin(&ctx)?;
    if op.impersonated {
        return Err(ApiError(HttpError::forbidden(
            "MFA cannot be reset during an impersonated session",
        )));
    }
    let reason = parse_reset_mfa(&body)?;
    if id == op.id {
        return Err(bad(
            "Use the MFA section on your own account page to manage your own MFA",
        ));
    }
    let id2 = id.clone();
    let email = state
        .read(&op, "users.mfa.write", |conn| {
            Box::pin(async move {
                let row: Option<(String,)> = sqlx::query_as(
                    r#"SELECT email FROM "PlatformUser" WHERE id::text = $1::text LIMIT 1"#,
                )
                .bind(&id2)
                .fetch_optional(&mut *conn)
                .await
                .map_err(|e| {
                    tracing::error!(error = %e, "operators mfa reset lookup failed");
                    ApiError(HttpError::internal())
                })?;
                Ok::<_, ApiError>(row.map(|r| r.0))
            })
        })
        .await?;
    let Some(email) = email else {
        return Err(ApiError(HttpError::not_found("Platform user not found")));
    };
    // Audit intent (write tx) before the irreversible central leg.
    state
        .write(&op, "users.mfa.reset", |conn| {
            Box::pin(async move {
                sqlx::query("SELECT 1")
                    .execute(&mut *conn)
                    .await
                    .map_err(|e| {
                        tracing::error!(error = %e, "operators mfa reset audit tx failed");
                        ApiError(HttpError::internal())
                    })?;
                Ok::<_, ApiError>(())
            })
        })
        .await?;
    let result = central_reset_mfa(&state, &id, &email, &op.id, reason.as_deref()).await?;
    // Audit completion.
    state
        .write(&op, "users.mfa.reset.complete", |conn| {
            Box::pin(async move {
                sqlx::query("SELECT 1")
                    .execute(&mut *conn)
                    .await
                    .map_err(|e| {
                        tracing::error!(error = %e, "operators mfa reset audit tx failed");
                        ApiError(HttpError::internal())
                    })?;
                Ok::<_, ApiError>(())
            })
        })
        .await?;
    Ok(Json(json!({
        "success": true,
        "sessionsRevoked": result["sessionsRevoked"],
        "emailSent": result["emailSent"],
    })))
}

/// Central auth MFA reset leg (service token; the token is the
/// shared INTERNAL_SERVICE_SECRET held in PlatformState).
async fn central_reset_mfa(
    state: &PlatformState,
    user_id: &str,
    email: &str,
    actor_id: &str,
    reason: Option<&str>,
) -> Result<Value, ApiError> {
    if state.internal_token.is_empty() {
        return Err(seam(
            "central Better Auth resetMfaCentral (INTERNAL_SERVICE_SECRET absent)",
        ));
    }
    let base = std::env::var("AUTH_INTERNAL_URL")
        .ok()
        .filter(|v| !v.is_empty())
        .or_else(|| {
            std::env::var("AUTH_SERVICE_URL")
                .ok()
                .filter(|v| !v.is_empty())
        })
        .unwrap_or_else(|| "http://auth:4200".to_string());
    let client = reqwest::Client::builder()
        .timeout(std::time::Duration::from_secs(10))
        .build()
        .map_err(|_| ApiError(HttpError::new(503, "Central auth service unavailable")))?;
    let resp = client
        .post(format!("{}/internal/mfa/reset", base.trim_end_matches('/')))
        .header("x-platform-service-token", &*state.internal_token)
        .json(&json!({
            "userId": user_id,
            "email": email,
            "actorId": actor_id,
            "reason": reason,
        }))
        .send()
        .await
        .map_err(|e| {
            ApiError(HttpError::new(
                503,
                format!("Central auth service unavailable: {e}"),
            ))
        })?;
    let status = resp.status().as_u16();
    let body: Value = resp.json().await.unwrap_or(Value::Null);
    if (200..300).contains(&status) {
        return Ok(body);
    }
    if status == 404 {
        return Err(ApiError(HttpError::not_found(
            "Central auth user not found for this operator",
        )));
    }
    Err(ApiError(HttpError::new(
        503,
        format!("Central auth MFA reset failed (HTTP {status})"),
    )))
}

/// GET /api/users/{id}/sessions — existence guard, then seam.
pub async fn list_sessions(
    State(state): State<PlatformState>,
    ctx: Option<Extension<OperatorContext>>,
    Path(id): Path<String>,
) -> HandlerResult {
    let op = superadmin(&ctx)?;
    let exists = state
        .read(&op, "users.read", |conn| {
            Box::pin(async move { repo_write::exists_by_id(conn, &id).await })
        })
        .await?;
    if !exists {
        return Err(ApiError(HttpError::not_found("Platform user not found")));
    }
    Err(seam(&format!("{CENTRAL} listCentralSessions")))
}

/// DELETE /api/users/{id}/sessions/{sessionId} — guard, then seam.
pub async fn revoke_session(
    State(state): State<PlatformState>,
    ctx: Option<Extension<OperatorContext>>,
    Path((id, _session_id)): Path<(String, String)>,
) -> HandlerResult {
    let op = superadmin(&ctx)?;
    let exists = state
        .read(&op, "users.read", |conn| {
            Box::pin(async move { repo_write::exists_by_id(conn, &id).await })
        })
        .await?;
    if !exists {
        return Err(ApiError(HttpError::not_found("Platform user not found")));
    }
    Err(seam(&format!("{CENTRAL} revokeCentralSession")))
}

/// GET /api/users/invites (SUPERADMIN) — fully implemented.
pub async fn list_invites(
    State(state): State<PlatformState>,
    ctx: Option<Extension<OperatorContext>>,
) -> HandlerResult {
    let op = superadmin(&ctx)?;
    let data = state
        .read(&op, "users.read", |conn| {
            Box::pin(async move { repo_write::list_invites(conn).await })
        })
        .await?;
    Ok(Json(json!({ "data": data })))
}

/// DELETE /api/users/invites/{id} — fully implemented.
pub async fn revoke_invite(
    State(state): State<PlatformState>,
    ctx: Option<Extension<OperatorContext>>,
    Path(id): Path<String>,
) -> HandlerResult {
    let op = superadmin(&ctx)?;
    state
        .write(&op, "users.write", |conn| {
            Box::pin(async move { repo_write::revoke_invite(conn, &id).await })
        })
        .await?;
    Ok(Json(repo_write::success()))
}

fn admin_base_url(stored: Option<&Value>) -> String {
    if let Some(url) = stored
        .and_then(|v| v.get("adminUrl"))
        .and_then(Value::as_str)
        .filter(|u| u.starts_with("http://") || u.starts_with("https://"))
    {
        return url.trim_end_matches('/').to_string();
    }
    if let Ok(url) = std::env::var("PLATFORM_ADMIN_URL")
        && (url.starts_with("http://") || url.starts_with("https://"))
    {
        return url.trim_end_matches('/').to_string();
    }
    let app = stored
        .and_then(|v| v.get("appDomain"))
        .and_then(Value::as_str)
        .map(str::to_string)
        .filter(|v| !v.is_empty())
        .or_else(|| std::env::var("SAAS_APP_DOMAIN").ok())
        .filter(|v| !v.trim().is_empty())
        .or_else(|| std::env::var("SAAS_PRIMARY_DOMAIN").ok())
        .unwrap_or_default();
    let app = app.trim().trim_start_matches("www.");
    if app.is_empty() {
        String::new()
    } else {
        format!("https://console.{app}")
    }
}

/// POST /api/users/invite (201) — invite row written; mail leg
/// is the named absent seam, reported exactly as Node's
/// undelivered path (delivered=false, acceptUrl returned once
/// to the operator, never logged).
pub async fn invite_user(
    State(state): State<PlatformState>,
    ctx: Option<Extension<OperatorContext>>,
    Json(body): Json<Value>,
) -> Result<Response, ApiError> {
    let op = superadmin(&ctx)?;
    let dto = parse_invite(&body)?;
    // 64 hex chars from two CSPRNG uuids (Node randomBytes(32).hex).
    let token = format!("{}{}", Uuid::new_v4().simple(), Uuid::new_v4().simple());
    let (email, name, role, actor) = (
        dto.email,
        dto.name.trim().to_string(),
        dto.role,
        op.id.clone(),
    );
    let token2 = token.clone();
    let (invite, stored) = state
        .write(&op, "users.invite.write", |conn| {
            Box::pin(async move {
                let invite =
                    repo_write::create_invite(conn, &email, &name, &role, &token2, &actor).await?;
                let stored = repo_write::domains_setting(conn).await?;
                Ok::<_, ApiError>((invite, stored))
            })
        })
        .await?;
    let accept_url = format!(
        "{}/accept-invite?token={}",
        admin_base_url(stored.as_ref()),
        token
    );
    Ok(created(json!({
        "id": invite["id"], "email": invite["email"], "name": invite["name"],
        "role": invite["role"], "expiresAt": invite["expiresAt"],
        "delivered": false,
        "acceptUrl": accept_url,
        "deliveryError": "platform mail transport (PlatformMailService.sendInvite) seam is not wired in Rust; invite kept, share the accept link manually",
    })))
}

/// POST /api/users/invite/accept (public, 200) — validity guards,
/// then central-create seam (invite stays unused, retryable).
pub async fn accept_invite(
    State(state): State<PlatformState>,
    Json(body): Json<Value>,
) -> HandlerResult {
    let dto = parse_accept(&body)?;
    let token = dto.token.clone();
    let row = state
        .system_read("users.invite.accept", |conn| {
            Box::pin(async move { repo_write::invite_for_accept(conn, &token).await })
        })
        .await?;
    let Some((_email, _name, _role, used, expired, user_exists)) = row else {
        return Err(bad("Invalid or expired invite"));
    };
    if used || expired {
        return Err(bad("Invalid or expired invite"));
    }
    if user_exists {
        return Err(conflict("A platform user with this email exists"));
    }
    let _ = dto.name;
    Err(seam(&format!(
        "{CENTRAL} createCentralUser+roleSync on invite accept"
    )))
}
