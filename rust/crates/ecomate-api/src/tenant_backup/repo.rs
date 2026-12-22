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
