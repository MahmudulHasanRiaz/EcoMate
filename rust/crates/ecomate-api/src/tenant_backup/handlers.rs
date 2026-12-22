//! Thin tenant-backup handlers (Node tenant-backup.service.ts).
//! create/restore (queue job options + archive worker), remove
//! (storage delete seam), download (storage stream) honest 501.
use super::dto::*;
use super::repo;
use crate::tenant_middleware::TenantContext;
use axum::Json;
use axum::extract::{Extension, Path, State};
use ecomate_core::error::HttpError;
use ecomate_db::{AccessMode, DbPool, TxOptions, with_tenant};
use hmac::{Hmac, KeyInit, Mac};
use serde_json::{Value, json};
use sha2::Sha256;
use std::sync::Arc;
use uuid::Uuid;

#[derive(Clone)]
pub struct TenantBackupState {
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

pub async fn list(
    State(s): State<TenantBackupState>,
    ctx: Option<Extension<TenantContext>>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    let rows = with_tenant(&s.db, t, ro(), |conn| {
        Box::pin(async move {
            let sql = format!(
                r#"SELECT row_to_json(b) AS j FROM (
                     SELECT {} FROM "BackupJob"
                     WHERE tenant_id=$1::uuid AND {}
                     ORDER BY "createdAt" DESC, id DESC LIMIT 100) b"#,
                repo::COLUMNS,
                repo::VISIBLE
            );
            let r: Vec<(Value,)> = sqlx::query_as(sqlx::AssertSqlSafe(sql.as_str()))
                .bind(t)
                .fetch_all(&mut *conn)
                .await
                .map_err(repo::db_err)?;
            Ok::<_, ApiError>(r.into_iter().map(|x| x.0).collect::<Vec<_>>())
        })
    })
    .await?;
    Ok(Json(json!({
        "items": rows.iter().map(serialize).collect::<Vec<_>>()
    })))
}

pub async fn get_one(
    State(s): State<TenantBackupState>,
    ctx: Option<Extension<TenantContext>>,
    Path(p1): Path<String>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    let row = with_tenant(&s.db, t, ro(), |conn| {
        Box::pin(async move { repo::get_row(conn, t, &p1).await })
    })
    .await?;
    row.map(|r| Json(serialize(&r)))
        .ok_or_else(|| ApiError::not_found("Backup not found"))
}

pub async fn set_locked(
    State(s): State<TenantBackupState>,
    ctx: Option<Extension<TenantContext>>,
    Path(p1): Path<String>,
    Json(dto): Json<LockBody>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    // RETENTION_MS = 30d; unlock manual -> now+retention, lock -> NULL,
    // unlock snapshot -> unchanged (Node setTenantBackupLockedWrite).
    let row = with_tenant(&s.db, t, TxOptions::default(), |conn| {
        Box::pin(async move {
            let found_sql = format!(
                r#"SELECT type, locked FROM "BackupJob"
                   WHERE tenant_id=$1::uuid AND id=$2 AND {} LIMIT 1"#,
                repo::VISIBLE
            );
            let found: Option<(String, bool)> =
                sqlx::query_as(sqlx::AssertSqlSafe(found_sql.as_str()))
                    .bind(t)
                    .bind(&p1)
                    .fetch_optional(&mut *conn)
                    .await
                    .map_err(repo::db_err)?;
            let (row_type, locked) =
                found.ok_or_else(|| ApiError::not_found("Backup not found"))?;
            let next = dto.locked.unwrap_or(!locked);
            let expires = if next {
                "NULL".to_string()
            } else if row_type == "manual" {
                "((now() + interval '30 days') AT TIME ZONE 'UTC')".to_string()
            } else {
                "\"expiresAt\"".to_string()
            };
            let sql = format!(
                r#"UPDATE "BackupJob" SET locked=$3, "expiresAt"={expires},
                     "updatedAt"=(now() AT TIME ZONE 'UTC')
                   WHERE tenant_id=$1::uuid AND id=$2 AND {}
                   RETURNING row_to_json("BackupJob") AS j"#,
                repo::VISIBLE
            );
            // RETURNING row_to_json gives raw columns; re-read shaped row.
            let updated: Option<(Value,)> = sqlx::query_as(sqlx::AssertSqlSafe(sql.as_str()))
                .bind(t)
                .bind(&p1)
                .bind(next)
                .fetch_optional(&mut *conn)
                .await
                .map_err(repo::db_err)?;
            if updated.is_none() {
                return Err(ApiError::not_found("Backup not found"));
            }
            repo::get_row(conn, t, &p1)
                .await?
                .ok_or_else(|| ApiError::not_found("Backup not found"))
        })
    })
    .await?;
    Ok(Json(serialize(&row)))
}

fn download_secret() -> Result<String, ApiError> {
    for key in [
        "BACKUP_DOWNLOAD_SECRET",
        "JWT_SECRET",
        "INTERNAL_SERVICE_SECRET",
    ] {
        if let Ok(v) = std::env::var(key)
            && !v.is_empty()
        {
            return Ok(v);
        }
    }
    Err(ApiError::bad(
        "Backup download signing secret is not configured",
    ))
}

pub async fn download_ticket(
    State(s): State<TenantBackupState>,
    ctx: Option<Extension<TenantContext>>,
    Path(p1): Path<String>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    let id = p1.clone();
    let row = with_tenant(&s.db, t, ro(), |conn| {
        Box::pin(async move { repo::get_row(conn, t, &id).await })
    })
    .await?
    .ok_or_else(|| ApiError::not_found("Backup not found"))?;
    if row["status"] != json!("completed") || row["fileKey"].is_null() {
        return Err(ApiError::bad("Backup file is not available"));
    }
    let exp_ms = time::OffsetDateTime::now_utc().unix_timestamp() * 1000 + 15 * 60 * 1000;
    let payload = base64url(
        json!({
            "backupId": p1, "tenantId": t.to_string(), "exp": exp_ms,
            "nonce": Uuid::new_v4().to_string(),
        })
        .to_string()
        .as_bytes(),
    );
    let mut mac = Hmac::<Sha256>::new_from_slice(download_secret()?.as_bytes())
        .map_err(|_| ApiError(HttpError::internal()))?;
    mac.update(payload.as_bytes());
    let signature = base64url(&mac.finalize().into_bytes());
    let expires_at = time::OffsetDateTime::from_unix_timestamp(exp_ms / 1000)
        .map(|t| {
            t.format(&time::format_description::well_known::Rfc3339)
                .unwrap_or_default()
        })
        .unwrap_or_default();
    Ok(Json(json!({
        "url": format!("/api/tenant-backup/download?ticket={payload}.{signature}"),
        "expiresAt": expires_at,
    })))
}

pub async fn create() -> HandlerResult {
    Err(ApiError::not_implemented(
        "not yet ported (wave 11 tenant-backup: create enqueue jobId/attempts + archive worker)",
    ))
}
pub async fn remove() -> HandlerResult {
    Err(ApiError::not_implemented(
        "not yet ported (wave 11 tenant-backup: remove storage delete seam)",
    ))
}
pub async fn restore() -> HandlerResult {
    Err(ApiError::not_implemented(
        "not yet ported (wave 11 tenant-backup: restore claim + enqueue + archive worker)",
    ))
}
pub async fn download() -> HandlerResult {
    Err(ApiError::not_implemented(
        "not yet ported (wave 11 tenant-backup: ticket download storage stream)",
    ))
}
