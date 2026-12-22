//! Thin tenant-auth handlers (Node auth.service.ts). Central-auth
//! proxy legs: change-password is honest 501 after exact local
//! validation; profile/email-verification central mirrors are
//! warn-and-swallow in Node and have no client in this state, so
//! the tenant row (authoritative response) is written and the
//! mirror is a named gap (SWEEP5-A.md), never faked.
use super::dto::*;
use super::repo;
use crate::guard::AuthUser;
use crate::tenant_middleware::TenantContext;
use axum::Json;
use axum::extract::{Extension, State};
use ecomate_core::error::HttpError;
use ecomate_db::{AccessMode, DbPool, TxOptions, with_tenant};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::sync::Arc;
use uuid::Uuid;

#[derive(Clone)]
pub struct TenantAuthState {
    pub db: Arc<DbPool>,
}

fn tenant(ctx: &Option<Extension<TenantContext>>) -> Result<Uuid, ApiError> {
    ctx.as_ref()
        .and_then(|Extension(c)| c.tenant_id.parse().ok())
        .ok_or_else(|| ApiError(HttpError::forbidden("Tenant context required")))
}
fn ro() -> TxOptions {
    TxOptions {
        access_mode: AccessMode::ReadOnly,
        ..Default::default()
    }
}
fn actor(user: &Option<Extension<AuthUser>>) -> Result<&AuthUser, ApiError> {
    // Guard resolves OwnScoped routes before handlers in Node;
    // absent actor here means the guard let a public shape through.
    user.as_ref()
        .map(|Extension(u)| u)
        .ok_or_else(|| ApiError::unauthorized("User not found"))
}

pub async fn me(
    State(s): State<TenantAuthState>,
    ctx: Option<Extension<TenantContext>>,
    user: Option<Extension<AuthUser>>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    let u = actor(&user)?;
    let (user_id, role, permissions) = (
        u.user_id.clone(),
        u.role.as_str().to_string(),
        u.permissions.clone(),
    );
    let profile = with_tenant(&s.db, t, ro(), |conn| {
        Box::pin(async move {
            let sql = format!(
                r#"SELECT {} AS j, u."betterAuthUserId" FROM "User" u
                   WHERE u.tenant_id=$1::uuid AND u.id=$2 LIMIT 1"#,
                repo::PROFILE_JSON
            );
            let row: Option<(Value, Option<String>)> =
                sqlx::query_as(sqlx::AssertSqlSafe(sql.as_str()))
                    .bind(t)
                    .bind(&user_id)
                    .fetch_optional(&mut *conn)
                    .await
                    .map_err(repo::db_err)?;
            let (mut profile, ba_id) =
                row.ok_or_else(|| ApiError::unauthorized("User not found"))?;
            let is_employee = match &ba_id {
                Some(ba) => {
                    let r: Option<(String,)> = sqlx::query_as(
                        r#"SELECT e.id FROM "Employee" e
                           WHERE e.tenant_id=$1::uuid AND e."betterAuthUserId"=$2
                           LIMIT 1"#,
                    )
                    .bind(t)
                    .bind(ba)
                    .fetch_optional(&mut *conn)
                    .await
                    .map_err(repo::db_err)?;
                    r.is_some()
                }
                None => false,
            };
            if let Some(obj) = profile.as_object_mut() {
                obj.insert("role".into(), json!(role));
                obj.insert("isEmployee".into(), json!(is_employee));
                obj.insert("permissions".into(), json!(permissions));
            }
            Ok::<_, ApiError>(profile)
        })
    })
    .await?;
    Ok(Json(profile))
}

pub async fn update_profile(
    State(s): State<TenantAuthState>,
    ctx: Option<Extension<TenantContext>>,
    user: Option<Extension<AuthUser>>,
    Json(body): Json<Value>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    let user_id = actor(&user)?.user_id.clone();
    // UpdateProfileDto: all @IsOptional; null skips validators but
    // is still `!== undefined` in the service (binds NULL).
    for k in ["firstName", "lastName", "phoneNumber"] {
        let _ = opt_string(&body, k)?;
    }
    let email = opt_string(&body, "email")?;
    if let Some(e) = &email
        && !is_email(e)
    {
        return Err(ApiError::bad("email must be an email"));
    }
    // Service order: email conflict, then phone normalize, then
    // user load. Phone normalize is pure; do it before the tx but
    // after the email-conflict read would need a tx split — keep
    // Node order inside one tx below (normalize there).
    let first = field(&body, "firstName").cloned();
    let last = field(&body, "lastName").cloned();
    let email_v = field(&body, "email").cloned();
    let phone_v = field(&body, "phoneNumber").cloned();
    let row = with_tenant(&s.db, t, TxOptions::default(), |conn| {
        Box::pin(async move {
            if let Some(Value::String(e)) = &email_v {
                let existing: Option<(String,)> = sqlx::query_as(
                    r#"SELECT u.id FROM "User" u
                       WHERE u.tenant_id=$1::uuid AND u.email=$2 LIMIT 1"#,
                )
                .bind(t)
                .bind(e)
                .fetch_optional(&mut *conn)
                .await
                .map_err(repo::db_err)?;
                if let Some((id,)) = existing
                    && id != user_id
                {
                    return Err(ApiError::conflict("Email is already in use"));
                }
            }
            // phoneNumber present: normalizePhone(dto) — null/wrong
            // shapes already DTO-checked; null normalizes to None
            // in JS only via throw (replace on null) -> 500 class.
            let phone_norm: Option<Option<String>> = match &phone_v {
                None => None,
                Some(Value::String(p)) => Some(Some(
                    normalize_phone(p).ok_or_else(|| ApiError::bad("Invalid phone number"))?,
                )),
                Some(_) => return Err(ApiError::internal()),
            };
            let exists: Option<(String,)> = sqlx::query_as(
                r#"SELECT u.id FROM "User" u
                   WHERE u.tenant_id=$1::uuid AND u.id=$2 LIMIT 1"#,
            )
            .bind(t)
            .bind(&user_id)
            .fetch_optional(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            if exists.is_none() {
                return Err(ApiError::unauthorized("User not found"));
            }
            let sql = format!(
                r#"UPDATE "User" AS u SET
                  "firstName"=CASE WHEN $3 THEN $4 ELSE u."firstName" END,
                  "lastName"=CASE WHEN $5 THEN $6 ELSE u."lastName" END,
                  email=CASE WHEN $7 THEN $8 ELSE u.email END,
                  "phoneNumber"=CASE WHEN $9 THEN $10 ELSE u."phoneNumber" END,
                  "updatedAt"=(now() AT TIME ZONE 'UTC')
                  WHERE u.tenant_id=$1::uuid AND u.id=$2
                  RETURNING {} AS j"#,
                repo::PROFILE_JSON
            );
            let str_or_null = |v: &Option<Value>| match v {
                Some(Value::String(s)) => Some(s.clone()),
                _ => None,
            };
            let r: Option<(Value,)> = sqlx::query_as(sqlx::AssertSqlSafe(sql.as_str()))
                .bind(t)
                .bind(&user_id)
                .bind(first.is_some())
                .bind(str_or_null(&first))
                .bind(last.is_some())
                .bind(str_or_null(&last))
                .bind(email_v.is_some())
                .bind(str_or_null(&email_v))
                .bind(phone_norm.is_some())
                .bind(phone_norm.flatten())
                .fetch_optional(&mut *conn)
                .await
                .map_err(repo::db_err)?;
            // Central mirror (updateCentralUser) skipped: no client
            // in state; Node warn-and-swallows its failure (gap).
            r.map(|x| x.0)
                .ok_or_else(|| ApiError::unauthorized("User not found"))
        })
    })
    .await?;
    Ok(Json(row))
}

pub async fn change_password(
    State(s): State<TenantAuthState>,
    ctx: Option<Extension<TenantContext>>,
    user: Option<Extension<AuthUser>>,
    Json(body): Json<Value>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    let u = actor(&user)?;
    let (user_id, impersonated) = (u.user_id.clone(), u.impersonated);
    // ChangePasswordDto first (Nest pipe before controller body).
    let current = req_string(&body, "currentPassword")?;
    let new = req_string(&body, "newPassword")?;
    if !strong_password(&new) {
        return Err(ApiError::bad(
            "Password must be at least 8 characters with uppercase, lowercase, number, and special character",
        ));
    }
    if impersonated {
        return Err(ApiError::forbidden(
            "Password changes are not allowed during an impersonated session",
        ));
    }
    if current == new {
        return Err(ApiError::bad(
            "New password must be different from current password",
        ));
    }
    let exists = with_tenant(&s.db, t, ro(), |conn| {
        Box::pin(async move {
            let r: Option<(String,)> = sqlx::query_as(
                r#"SELECT u.id FROM "User" u
                   WHERE u.tenant_id=$1::uuid AND u.id=$2 LIMIT 1"#,
            )
            .bind(t)
            .bind(&user_id)
            .fetch_optional(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            Ok::<_, ApiError>(r.is_some())
        })
    })
    .await?;
    if !exists {
        return Err(ApiError::unauthorized("User not found"));
    }
    Err(ApiError::not_implemented(
        "not yet ported (tenant_auth change-password: central auth proxy leg changeCentralPassword with session cookie/host)",
    ))
}

pub async fn verify_email(
    State(s): State<TenantAuthState>,
    ctx: Option<Extension<TenantContext>>,
    Json(body): Json<Value>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    let token = req_string(&body, "token")?;
    // Node: sha256(token + (JWT_SECRET || '')) hex. Env read only
    // as hash salt, never logged/returned.
    let secret = std::env::var("JWT_SECRET").unwrap_or_default();
    let hashed: String = Sha256::digest(format!("{token}{secret}").as_bytes())
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect();
    with_tenant(&s.db, t, TxOptions::default(), |conn| {
        Box::pin(async move {
            let matched: Option<(String, String)> = sqlx::query_as(
                r#"SELECT v.id, v.email FROM "VerificationToken" v
                   WHERE v.tenant_id=$1::uuid AND v.token=$2
                     AND v.type::text='EMAIL_VERIFICATION'
                     AND v."usedAt" IS NULL
                     AND v."expiresAt" > (now() AT TIME ZONE 'UTC')
                   LIMIT 1"#,
            )
            .bind(t)
            .bind(&hashed)
            .fetch_optional(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            let (token_id, email) =
                matched.ok_or_else(|| ApiError::bad("Invalid or expired verification token"))?;
            // updateWhere requireOne on email; central mirror of
            // emailVerified skipped (Node warn-and-swallow; gap).
            let updated: Option<(String,)> = sqlx::query_as(
                r#"UPDATE "User" AS u SET "emailVerified"=true,
                     "updatedAt"=(now() AT TIME ZONE 'UTC')
                   WHERE u.tenant_id=$1::uuid AND u.email=$2
                   RETURNING u.id"#,
            )
            .bind(t)
            .bind(&email)
            .fetch_optional(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            if updated.is_none() {
                return Err(ApiError::internal());
            }
            sqlx::query(
                r#"UPDATE "VerificationToken" AS v
                   SET "usedAt"=(now() AT TIME ZONE 'UTC')
                   WHERE v.tenant_id=$1::uuid AND v.id=$2"#,
            )
            .bind(t)
            .bind(&token_id)
            .execute(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            Ok::<_, ApiError>(())
        })
    })
    .await?;
    Ok(Json(json!({"message": "Email verified successfully"})))
}
