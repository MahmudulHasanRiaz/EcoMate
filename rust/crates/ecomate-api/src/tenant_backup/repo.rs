//! Tenant-backup SQL (Node tenant-backup + backup drizzle repos).
use super::dto::ApiError;
use ecomate_core::error::HttpError;
use serde_json::Value;
use sqlx::PgConnection;
use uuid::Uuid;

pub(super) fn db_err(e: sqlx::Error) -> ApiError {
    tracing::error!(error = %e, "tenant-backup query failed");
    ApiError(HttpError::internal())
}

pub(super) const COLUMNS: &str = r#"tenant_id AS "tenantId", id, type, scope, status,
 "fileKey", "fileSize"::text AS "fileSize", checksum,
 "dbDumpSize"::text AS "dbDumpSize", "filesSize"::text AS "filesSize",
 locked, "errorMessage", progress, stage, manifest, "createdBy",
 to_char("expiresAt",'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS "expiresAt",
 to_char("startedAt",'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS "startedAt",
 to_char("completedAt",'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS "completedAt",
 to_char("createdAt",'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS "createdAt",
 to_char("updatedAt",'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS "updatedAt""#;

/// Visibility: manual/snapshot rows with a manifest marker.
pub(super) const VISIBLE: &str = r#"type = ANY(ARRAY['manual','tenant_snapshot']::text[])
  AND manifest IS NOT NULL AND manifest <> 'null'::jsonb"#;

pub(super) async fn get_row(
    conn: &mut PgConnection,
    t: Uuid,
    id: &str,
) -> Result<Option<Value>, ApiError> {
    let sql = format!(
        r#"SELECT row_to_json(b) AS j FROM (
             SELECT {COLUMNS} FROM "BackupJob"
             WHERE tenant_id=$1::uuid AND id=$2 AND {VISIBLE} LIMIT 1) b"#
    );
    let r: Option<(Value,)> = sqlx::query_as(sqlx::AssertSqlSafe(sql.as_str()))
        .bind(t)
        .bind(id)
        .fetch_optional(&mut *conn)
        .await
        .map_err(db_err)?;
    Ok(r.map(|x| x.0))
}

/// Node ACTIVE_STATUSES.
pub(super) const ACTIVE: [&str; 3] = ["pending", "running", "restoring"];

/// Advisory xact lock, key byte-identical to Node
/// (`tenant-backup:<tenantId>` hashtext) so Rust/Node creators
/// serialise against each other during coexistence.
pub(super) async fn advisory_lock(conn: &mut PgConnection, t: Uuid) -> Result<(), ApiError> {
    sqlx::query("SELECT pg_advisory_xact_lock(hashtext($1))")
        .bind(format!("tenant-backup:{t}"))
        .execute(&mut *conn)
        .await
        .map_err(db_err)?;
    Ok(())
}

pub(super) async fn active_exists(conn: &mut PgConnection, t: Uuid) -> Result<bool, ApiError> {
    let sql = format!(
        r#"SELECT id FROM "BackupJob" WHERE tenant_id=$1::uuid AND {VISIBLE}
           AND status = ANY($2::text[]) LIMIT 1"#
    );
    let r: Option<(String,)> = sqlx::query_as(sqlx::AssertSqlSafe(sql.as_str()))
        .bind(t)
        .bind(ACTIVE.iter().map(|s| s.to_string()).collect::<Vec<_>>())
        .fetch_optional(&mut *conn)
        .await
        .map_err(db_err)?;
    Ok(r.is_some())
}

/// Node createJob insert (manual, pending, manifest marker,
/// expiresAt = now + 30d retention). Caller holds advisory lock
/// and has checked active_exists in the same tx.
pub(super) async fn insert_job(
    conn: &mut PgConnection,
    t: Uuid,
    id: &str,
    scope: &str,
    created_by: Option<&str>,
    manifest: &Value,
) -> Result<Value, ApiError> {
    sqlx::query(
        r#"INSERT INTO "BackupJob" (tenant_id, id, type, scope, status,
             progress, stage, locked, "createdBy", "expiresAt", manifest,
             "createdAt", "updatedAt")
           VALUES ($1::uuid, $2, 'manual', $3, 'pending', 0, NULL, false,
             $4, ((now() + interval '30 days') AT TIME ZONE 'UTC'),
             $5::jsonb, (now() AT TIME ZONE 'UTC'),
             (now() AT TIME ZONE 'UTC'))"#,
    )
    .bind(t)
    .bind(id)
    .bind(scope)
    .bind(created_by)
    .bind(manifest)
    .execute(&mut *conn)
    .await
    .map_err(db_err)?;
    get_row(conn, t, id)
        .await?
        .ok_or_else(|| ApiError::not_found("Backup not found"))
}

/// Node claimRestore CAS: completed -> restoring.
/// Returns "active" | "changed" | "ok" (service Conflict texts).
pub(super) async fn claim_restore(
    conn: &mut PgConnection,
    t: Uuid,
    id: &str,
) -> Result<&'static str, ApiError> {
    advisory_lock(conn, t).await?;
    reap_stale(conn, t).await?;
    if active_exists(conn, t).await? {
        return Ok("active");
    }
    let sql = format!(
        r#"UPDATE "BackupJob" SET status='restoring', progress=0,
             stage='verifying', "errorMessage"=NULL,
             "updatedAt"=(now() AT TIME ZONE 'UTC')
           WHERE tenant_id=$1::uuid AND id=$2 AND status='completed'
             AND {VISIBLE}
           RETURNING id"#
    );
    let r: Option<(String,)> = sqlx::query_as(sqlx::AssertSqlSafe(sql.as_str()))
        .bind(t)
        .bind(id)
        .fetch_optional(&mut *conn)
        .await
        .map_err(db_err)?;
    Ok(if r.is_some() { "ok" } else { "changed" })
}

/// Node deleteJob: conditional on still-unlocked + non-active.
pub(super) async fn delete_job(
    conn: &mut PgConnection,
    t: Uuid,
    id: &str,
) -> Result<bool, ApiError> {
    let sql = format!(
        r#"DELETE FROM "BackupJob" WHERE tenant_id=$1::uuid AND id=$2
             AND locked=false AND status <> ALL($3::text[]) AND {VISIBLE}
           RETURNING id"#
    );
    let r: Option<(String,)> = sqlx::query_as(sqlx::AssertSqlSafe(sql.as_str()))
        .bind(t)
        .bind(id)
        .bind(ACTIVE.iter().map(|s| s.to_string()).collect::<Vec<_>>())
        .fetch_optional(&mut *conn)
        .await
        .map_err(db_err)?;
    Ok(r.is_some())
}

/// Queue-enqueue failure marks (Node markCreateQueueFailed /
/// markRestoreQueueFailed): create -> failed, restore -> completed.
pub(super) async fn mark_queue_failed(
    conn: &mut PgConnection,
    t: Uuid,
    id: &str,
    restore: bool,
    error: &str,
) -> Result<(), ApiError> {
    let sql = if restore {
        r#"UPDATE "BackupJob" SET status='completed', stage=NULL,
             "errorMessage"=$3, "updatedAt"=(now() AT TIME ZONE 'UTC')
           WHERE tenant_id=$1::uuid AND id=$2"#
    } else {
        r#"UPDATE "BackupJob" SET status='failed',
             "errorMessage"=$3, "updatedAt"=(now() AT TIME ZONE 'UTC')
           WHERE tenant_id=$1::uuid AND id=$2"#
    };
    sqlx::query(sql)
        .bind(t)
        .bind(id)
        .bind(error)
        .execute(&mut *conn)
        .await
        .map_err(db_err)?;
    Ok(())
}

/// Orphan grace, same env/default as the worker reconcile
/// (BACKUP_ORPHAN_GRACE_MS, 30min). Progress writes touch
/// "updatedAt", so an active row older than this has a dead
/// pipeline (staging: "Running 7%" since 19 Dec, blocking every
/// new backup via active_exists forever).
pub(super) fn orphan_grace_ms() -> i64 {
    std::env::var("BACKUP_ORPHAN_GRACE_MS")
        .ok()
        .and_then(|v| v.parse().ok())
        .filter(|v| *v > 0)
        .unwrap_or(30 * 60 * 1000)
}

/// Watchdog: stale pending/running backup -> failed with reason;
/// stale restoring -> back to completed (the archive is intact;
/// only the restore died) with reason. Returns rows reaped.
/// Timestamps are naive-UTC in DDL, compare in that frame.
/// Backup state never gates login/orders — this only runs on
/// tenant-backup endpoints.
pub(super) async fn reap_stale(conn: &mut PgConnection, t: Uuid) -> Result<u64, ApiError> {
    let grace = orphan_grace_ms();
    let sql = format!(
        r#"UPDATE "BackupJob"
           SET status = CASE WHEN status='restoring' THEN 'completed' ELSE 'failed' END,
               stage = NULL,
               "errorMessage" = 'Timed out: no progress heartbeat within the orphan grace period; marked stale by watchdog',
               "completedAt" = CASE WHEN status='restoring' THEN "completedAt"
                                    ELSE (now() AT TIME ZONE 'UTC') END,
               "updatedAt" = (now() AT TIME ZONE 'UTC')
           WHERE tenant_id=$1::uuid AND {VISIBLE}
             AND status = ANY($2::text[])
             AND "updatedAt" < (now() AT TIME ZONE 'UTC')
                   - ($3::bigint * interval '1 millisecond')"#
    );
    let r = sqlx::query(sqlx::AssertSqlSafe(sql.as_str()))
        .bind(t)
        .bind(ACTIVE.iter().map(|s| s.to_string()).collect::<Vec<_>>())
        .bind(grace)
        .execute(&mut *conn)
        .await
        .map_err(db_err)?;
    Ok(r.rows_affected())
}
