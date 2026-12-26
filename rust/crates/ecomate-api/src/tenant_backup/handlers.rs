//! Tenant-backup handlers (Node tenant-backup.service.ts +
//! tenant-backup-drizzle.repository.ts, main). list/get/lock/
//! download-ticket SQL legs; create/restore validate + claim in
//! the advisory-lock tx exactly as Node, then enqueue through
//! the registered BullMQ seam (bin wires the producer; absent
//! seam = conditional 501 BEFORE any row/claim mutation, never
//! an orphan pending row or a fake enqueue). remove/download
//! ride the private-backup storage legs in `storage.rs`.
//! Activity-log record leg not ported (same gap as lock).
use super::dto::*;
use super::{repo, storage};
use crate::guard::AuthUser;
use crate::tenant_middleware::TenantContext;
use axum::Json;
use axum::extract::{Extension, Path, Query, State};
use axum::http::{StatusCode, header};
use axum::response::{IntoResponse, Response};
use ecomate_core::error::HttpError;
use ecomate_db::{AccessMode, DbPool, TxOptions, with_tenant};
use hmac::{Hmac, KeyInit, Mac};
use serde_json::{Value, json};
use sha2::Sha256;
use std::collections::HashMap;
use std::sync::{Arc, OnceLock};
use uuid::Uuid;

/// BullMQ enqueue seam for the `tenant-backup` queue. The bin
/// registers the producer adapter (Node options: jobId
/// `tenant-backup-{id}` / `tenant-backup-restore-{id}`,
/// attempts 1, removeOnComplete/Fail true; payload
/// {operation, backupId, tenantId, tenantSlug?}).
#[async_trait::async_trait]
pub trait TenantBackupEnqueuer: Send + Sync {
    /// Enqueue backup/restore job; returns job id.
    async fn enqueue(
        &self,
        tenant: Uuid,
        tenant_slug: &str,
        operation: &str,
        backup_id: &str,
    ) -> Result<String, String>;
}

/// Pure Node enqueue mapping (tenant-backup.service.ts create /
/// requestRestore): queue `tenant-backup`, job name = operation,
/// payload `tenantJobPayload({operation, backupId})` (tenantSlug
/// only when the context carries one), jobId
/// `tenant-backup-{id}` / `tenant-backup-restore-{id}`. The bin
/// adapter applies attempts=1 (Node removeOnComplete/Fail=true;
/// the shared producer keeps counts instead — named gap).
/// Returns (job_name, payload, job_id).
pub fn enqueue_spec(
    tenant: Uuid,
    tenant_slug: &str,
    operation: &str,
    backup_id: &str,
) -> Result<(&'static str, Value, String), String> {
    let (job_name, job_id) = match operation {
        "backup" => ("backup", format!("tenant-backup-{backup_id}")),
        "restore" => ("restore", format!("tenant-backup-restore-{backup_id}")),
        other => return Err(format!("unknown tenant-backup operation: {other}")),
    };
    let mut payload = json!({
        "operation": operation,
        "backupId": backup_id,
        "tenantId": tenant.to_string(),
    });
    if !tenant_slug.is_empty()
        && let Some(obj) = payload.as_object_mut()
    {
        obj.insert(
            "tenantSlug".to_string(),
            Value::String(tenant_slug.to_string()),
        );
    }
    Ok((job_name, payload, job_id))
}

static ENQUEUER: OnceLock<Arc<dyn TenantBackupEnqueuer>> = OnceLock::new();

/// Register the enqueue seam once at boot (bin-owned wiring).
/// Returns false when a seam was already registered.
pub fn register_enqueue_seam(seam: Arc<dyn TenantBackupEnqueuer>) -> bool {
    ENQUEUER.set(seam).is_ok()
}

fn enqueuer() -> Result<&'static Arc<dyn TenantBackupEnqueuer>, ApiError> {
    ENQUEUER.get().ok_or_else(|| {
        ApiError::not_implemented(
            "tenant-backup enqueue seam not wired (bin must register the BullMQ producer for queue tenant-backup)",
        )
    })
}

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
    let rows = with_tenant(&s.db, t, TxOptions::default(), |conn| {
        Box::pin(async move {
            repo::reap_stale(conn, t).await?;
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
    let row = with_tenant(&s.db, t, TxOptions::default(), |conn| {
        Box::pin(async move {
            repo::reap_stale(conn, t).await?;
            repo::get_row(conn, t, &p1).await
        })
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

fn tenant_slug(ctx: &Option<Extension<TenantContext>>) -> String {
    ctx.as_ref()
        .map(|Extension(c)| c.slug.clone())
        .unwrap_or_default()
}

/// Node archiveEncryptionKey() fail-closed gate (create only):
/// secret presence, never the key material itself.
fn assert_archive_key_configured() -> Result<(), ApiError> {
    let set = ["TENANT_BACKUP_ENCRYPTION_KEY", "INTERNAL_SERVICE_SECRET"]
        .iter()
        .any(|k| std::env::var(k).is_ok_and(|v| !v.is_empty()));
    if set {
        Ok(())
    } else {
        // Node throws plain Error -> 500.
        Err(ApiError(HttpError::plain(
            500,
            "Tenant backup encryption key is not configured (TENANT_BACKUP_ENCRYPTION_KEY or INTERNAL_SERVICE_SECRET)",
        )))
    }
}

pub async fn create(
    State(s): State<TenantBackupState>,
    ctx: Option<Extension<TenantContext>>,
    user: Option<Extension<AuthUser>>,
    Json(dto): Json<CreateBody>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    let scope = dto.scope.unwrap_or_default();
    if scope != "db_only" && scope != "db_files" {
        return Err(ApiError::bad("scope must be db_only or db_files"));
    }
    // Fail closed before creating a row that can never succeed.
    assert_archive_key_configured()?;
    if std::env::var("TENANT_DATABASE_URL").is_ok_and(|v| v.is_empty())
        || std::env::var("TENANT_DATABASE_URL").is_err()
    {
        return Err(ApiError::bad(
            "Tenant backup is not configured (TENANT_DATABASE_URL)",
        ));
    }
    let seam = enqueuer()?;
    let id = Uuid::new_v4().to_string();
    let created_by = user.map(|Extension(u)| u.user_id);
    let (jid, jscope, jby) = (id.clone(), scope.clone(), created_by.clone());
    let row = with_tenant(&s.db, t, TxOptions::default(), |conn| {
        Box::pin(async move {
            repo::advisory_lock(conn, t).await?;
            repo::reap_stale(conn, t).await?;
            if repo::active_exists(conn, t).await? {
                return Err(ApiError::conflict(
                    "A backup or restore is already in progress for this tenant",
                ));
            }
            // ARCHIVE_MAGIC/VERSION marker (Node archive.ts).
            let manifest = json!({"format": "ECOBAK", "version": 1, "pending": true});
            repo::insert_job(conn, t, &jid, &jscope, jby.as_deref(), &manifest).await
        })
    })
    .await?;
    if let Err(e) = seam.enqueue(t, &tenant_slug(&ctx), "backup", &id).await {
        let msg: String = e.chars().take(1000).collect();
        let _ = with_tenant(&s.db, t, TxOptions::default(), |conn| {
            let id = id.clone();
            Box::pin(async move { repo::mark_queue_failed(conn, t, &id, false, &msg).await })
        })
        .await;
        return Err(ApiError(HttpError::plain(500, e)));
    }
    Ok(Json(serialize(&row)))
}

pub async fn remove(
    State(s): State<TenantBackupState>,
    ctx: Option<Extension<TenantContext>>,
    Path(p1): Path<String>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    let id = p1.clone();
    let row = with_tenant(&s.db, t, TxOptions::default(), |conn| {
        Box::pin(async move {
            repo::reap_stale(conn, t).await?;
            repo::get_row(conn, t, &id).await
        })
    })
    .await?
    .ok_or_else(|| ApiError::not_found("Backup not found"))?;
    if row["locked"] == json!(true) {
        return Err(ApiError::conflict(
            "Backup is locked; unlock it before deleting",
        ));
    }
    if repo::ACTIVE.contains(&row["status"].as_str().unwrap_or_default()) {
        return Err(ApiError::conflict("Backup is in progress"));
    }
    if let Some(key) = row["fileKey"].as_str().filter(|k| !k.is_empty()) {
        storage::delete_backup(&s.db, t, key).await?;
    }
    let deleted = with_tenant(&s.db, t, TxOptions::default(), |conn| {
        let id = p1.clone();
        Box::pin(async move { repo::delete_job(conn, t, &id).await })
    })
    .await?;
    if !deleted {
        return Err(ApiError::conflict(
            "Backup changed before it could be deleted",
        ));
    }
    Ok(Json(json!({"id": p1, "deleted": true})))
}

pub async fn restore(
    State(s): State<TenantBackupState>,
    ctx: Option<Extension<TenantContext>>,
    Path(p1): Path<String>,
    Json(dto): Json<RestoreBody>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    if dto.confirm_slug.as_deref() != Some(tenant_slug(&ctx).as_str())
        || dto.confirm_slug.as_deref().is_none_or(str::is_empty)
    {
        return Err(ApiError::bad(
            "confirmSlug must match your store slug to restore",
        ));
    }
    let id = p1.clone();
    let row = with_tenant(&s.db, t, ro(), |conn| {
        Box::pin(async move { repo::get_row(conn, t, &id).await })
    })
    .await?
    .ok_or_else(|| ApiError::not_found("Backup not found"))?;
    if row["status"] != json!("completed") || row["fileKey"].is_null() {
        return Err(ApiError::bad("Only a completed backup can be restored"));
    }
    if let Some(scope) = dto.scope.as_deref()
        && Some(scope) != row["scope"].as_str()
    {
        return Err(ApiError::bad(format!(
            "Backup scope is {}; restore scope must match",
            row["scope"].as_str().unwrap_or_default()
        )));
    }
    let seam = enqueuer()?;
    let claim = with_tenant(&s.db, t, TxOptions::default(), |conn| {
        let id = p1.clone();
        Box::pin(async move { repo::claim_restore(conn, t, &id).await })
    })
    .await?;
    match claim {
        "active" => {
            return Err(ApiError::conflict(
                "A backup or restore is already in progress for this tenant",
            ));
        }
        "ok" => {}
        _ => {
            return Err(ApiError::conflict(
                "Backup changed before restore could start",
            ));
        }
    }
    if let Err(e) = seam.enqueue(t, &tenant_slug(&ctx), "restore", &p1).await {
        let msg: String = e.chars().take(1000).collect();
        let _ = with_tenant(&s.db, t, TxOptions::default(), |conn| {
            let id = p1.clone();
            Box::pin(async move { repo::mark_queue_failed(conn, t, &id, true, &msg).await })
        })
        .await;
        return Err(ApiError(HttpError::plain(500, e)));
    }
    Ok(Json(json!({"id": p1, "status": "restoring"})))
}

/// Ticket-bound download (Node downloadByTicket): HMAC payload
/// carries tenant + backup; the ticket is the credential.
pub async fn download(
    State(s): State<TenantBackupState>,
    ctx: Option<Extension<TenantContext>>,
    Query(q): Query<HashMap<String, String>>,
) -> Response {
    match download_inner(&s, &ctx, q.get("ticket").map(String::as_str)).await {
        Ok(resp) => resp,
        Err(e) => e.into_response(),
    }
}

async fn download_inner(
    s: &TenantBackupState,
    ctx: &Option<Extension<TenantContext>>,
    ticket: Option<&str>,
) -> Result<Response, ApiError> {
    let t = tenant(ctx)?;
    let parts: Vec<&str> = ticket.unwrap_or_default().split('.').collect();
    if parts.len() != 2 || parts[0].is_empty() || parts[1].is_empty() {
        return Err(ApiError::bad("Invalid download ticket"));
    }
    let (payload, signature) = (parts[0], parts[1]);
    let mut mac = Hmac::<Sha256>::new_from_slice(download_secret()?.as_bytes())
        .map_err(|_| ApiError(HttpError::internal()))?;
    mac.update(payload.as_bytes());
    let expected = mac.finalize().into_bytes();
    let supplied = base64url_decode(signature).unwrap_or_default();
    // Constant-time compare (Node timingSafeEqual + length gate).
    let mut diff = (supplied.len() != expected.len()) as u8;
    for (a, b) in supplied.iter().zip(expected.iter()) {
        diff |= a ^ b;
    }
    if diff != 0 {
        return Err(ApiError::bad("Invalid download ticket"));
    }
    let decoded: Value = base64url_decode(payload)
        .and_then(|b| serde_json::from_slice(&b).ok())
        .ok_or_else(|| ApiError::bad("Invalid download ticket"))?;
    let backup_id = decoded["backupId"].as_str().unwrap_or_default();
    let exp_ms = decoded["exp"].as_f64().unwrap_or_default();
    let now_ms = time::OffsetDateTime::now_utc().unix_timestamp() * 1000;
    if backup_id.is_empty()
        || decoded["tenantId"].as_str() != Some(t.to_string().as_str())
        || exp_ms < now_ms as f64
    {
        return Err(ApiError::bad("Expired or invalid download ticket"));
    }
    let id = backup_id.to_string();
    let row = with_tenant(&s.db, t, ro(), |conn| {
        Box::pin(async move { repo::get_row(conn, t, &id).await })
    })
    .await?
    .ok_or_else(|| ApiError::not_found("Backup not found"))?;
    let file_key = row["fileKey"].as_str().unwrap_or_default();
    if row["status"] != json!("completed") || file_key.is_empty() {
        return Err(ApiError::bad("Backup file is not available"));
    }
    let bytes = storage::read_backup(&s.db, t, file_key).await?;
    let filename = format!(
        "tenant-backup-{}.ecobak",
        row["id"].as_str().unwrap_or_default()
    );
    Ok((
        StatusCode::OK,
        [
            (header::CONTENT_TYPE, "application/octet-stream".to_string()),
            (
                header::CONTENT_DISPOSITION,
                format!("attachment; filename=\"{filename}\""),
            ),
            (header::CONTENT_LENGTH, bytes.len().to_string()),
        ],
        bytes,
    )
        .into_response())
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used)]
mod tests {
    use super::*;

    #[test]
    fn enqueue_spec_matches_node() {
        let t = Uuid::parse_str("11111111-1111-4111-8111-111111111111").unwrap();
        let (job, payload, id) = enqueue_spec(t, "acme", "backup", "bk1").unwrap();
        assert_eq!(job, "backup");
        assert_eq!(id, "tenant-backup-bk1");
        assert_eq!(
            payload,
            json!({"operation":"backup","backupId":"bk1",
                   "tenantId":"11111111-1111-4111-8111-111111111111",
                   "tenantSlug":"acme"})
        );
        let (job, payload, id) = enqueue_spec(t, "", "restore", "bk1").unwrap();
        assert_eq!(job, "restore");
        assert_eq!(id, "tenant-backup-restore-bk1");
        assert!(payload.get("tenantSlug").is_none());
        assert!(enqueue_spec(t, "acme", "wipe", "bk1").is_err());
    }

    #[test]
    fn enqueue_seam_absent_is_conditional_501() {
        // Registry is process-global; only assert the error shape
        // when no seam was registered by another test/binary.
        if ENQUEUER.get().is_none() {
            let err = enqueuer().err().expect("seam absent");
            assert_eq!(err.0.status, 501);
        }
    }
}
