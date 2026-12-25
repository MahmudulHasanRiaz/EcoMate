//! Tenant-migration SQL (Node tenant-migration.service.ts +
//! migration-data-plane.service.ts getJob/uploadStatus, main 69d487c).
//! Node relies on RLS alone for these rows; explicit tenant_id=$1
//! (uuid bind) predicates added defence-in-depth, same row set.
use super::dto::ApiError;
use ecomate_core::error::HttpError;
use serde_json::Value;
use sqlx::PgConnection;
use uuid::Uuid;
pub(super) fn db_err(e: sqlx::Error) -> ApiError {
    tracing::error!(error=%e, "tenant-migration query failed");
    ApiError(HttpError::internal())
}
/// Node getJob: SELECT * ... WHERE id=$1, 404 'Migration job not found'.
pub(super) async fn job(conn: &mut PgConnection, t: Uuid, id: &str) -> Result<Value, ApiError> {
    let r: Option<(Value,)> = sqlx::query_as(
        r#"SELECT to_jsonb(j) FROM "TenantMigrationJob" j WHERE j.tenant_id=$1 AND j.id=$2"#,
    )
    .bind(t)
    .bind(id)
    .fetch_optional(conn)
    .await
    .map_err(db_err)?;
    r.map(|x| x.0)
        .ok_or_else(|| ApiError::not_found("Migration job not found"))
}
pub(super) fn iso(unix: i64) -> String {
    time::OffsetDateTime::from_unix_timestamp(unix)
        .ok()
        .and_then(|d| {
            d.format(&time::format_description::well_known::Rfc3339)
                .ok()
        })
        .unwrap_or_default()
}
/// Node setPhase(jobId, 'full_copy', {uploadTotalBytes}).
pub(super) async fn set_phase_upload(
    conn: &mut PgConnection,
    t: Uuid,
    id: &str,
    total: i64,
) -> Result<(), ApiError> {
    sqlx::query(
        r#"UPDATE "TenantMigrationJob" SET phase='full_copy',
             "uploadTotalBytes"=$3, "updatedAt"=CURRENT_TIMESTAMP
           WHERE tenant_id=$1 AND id=$2"#,
    )
    .bind(t)
    .bind(id)
    .bind(total)
    .execute(&mut *conn)
    .await
    .map_err(db_err)?;
    Ok(())
}

/// Node uploadChunk chunk insert (tenant_id bound explicitly;
/// Node relies on the column default from app.tenant_id).
pub(super) async fn insert_chunk(
    conn: &mut PgConnection,
    t: Uuid,
    job_id: &str,
    index: i64,
    bytes: i64,
    sha256: &str,
    storage_key: &str,
) -> Result<(), ApiError> {
    sqlx::query(
        r#"INSERT INTO "TenantMigrationChunk"
             (tenant_id, id, "jobId", "index", bytes, sha256, "storageKey")
           VALUES ($1, $2, $3, $4, $5, $6, $7)
           ON CONFLICT ("jobId", "index") DO NOTHING"#,
    )
    .bind(t)
    .bind(Uuid::new_v4().to_string())
    .bind(job_id)
    .bind(index)
    .bind(bytes)
    .bind(sha256)
    .bind(storage_key)
    .execute(&mut *conn)
    .await
    .map_err(db_err)?;
    Ok(())
}

/// Node assembleUploaded chunk rows, index order.
pub(super) async fn chunk_rows(
    conn: &mut PgConnection,
    t: Uuid,
    job_id: &str,
) -> Result<Vec<(i64, String, String)>, ApiError> {
    sqlx::query_as(
        r#"SELECT "index", sha256, "storageKey" FROM "TenantMigrationChunk"
           WHERE tenant_id=$1 AND "jobId"=$2 ORDER BY "index""#,
    )
    .bind(t)
    .bind(job_id)
    .fetch_all(&mut *conn)
    .await
    .map_err(db_err)
}

/// Node setPhase(jobId, 'completed', {progress:100, completedAt}).
pub(super) async fn set_phase_completed(
    conn: &mut PgConnection,
    t: Uuid,
    id: &str,
) -> Result<(), ApiError> {
    sqlx::query(
        r#"UPDATE "TenantMigrationJob" SET phase='completed', progress=100,
             "completedAt"=CURRENT_TIMESTAMP, "updatedAt"=CURRENT_TIMESTAMP
           WHERE tenant_id=$1 AND id=$2"#,
    )
    .bind(t)
    .bind(id)
    .execute(&mut *conn)
    .await
    .map_err(db_err)?;
    Ok(())
}

/// Catalog classification (tenant-backup/catalog.ts): preserve /
/// clear tables are never migration export tables.
const PRESERVE_TABLES: [&str; 8] = [
    "BackupJob",
    "TenantEntitlementCache",
    "UsageCounter",
    "StorageDailyGauge",
    "SwuDailyCounter",
    "InboxAuditLog",
    "MarketingAuditLog",
    "AdminActivityLog",
];
const CLEAR_TABLES: [&str; 8] = [
    "PackingLock",
    "OrderEditLock",
    "TrackingOutbox",
    "TrackingDispatch",
    "CourierReportCache",
    "AnalyticsDailyRollup",
    "CourierAuthToken",
    "VerificationToken",
];

pub(super) fn is_preserve_table(name: &str) -> bool {
    PRESERVE_TABLES.contains(&name)
}

pub(super) fn is_clear_table(name: &str) -> bool {
    CLEAR_TABLES.contains(&name)
}

pub(super) fn is_migration_table(name: &str) -> bool {
    !PRESERVE_TABLES.contains(&name)
        && !name.starts_with("SecurityEvent")
        && !CLEAR_TABLES.contains(&name)
        && !ecomate_domain::migration::EXCLUDE_TABLES.contains(&name)
}

/// Delta-capture catalog-lite (Node fetchCatalog +
/// migrationTables filter): tenant tables (tenant_id uuid) with
/// a PK, export-class only. Tenant tables without FORCE RLS
/// abort with Node's message. Returns table names.
pub(super) async fn delta_tables(conn: &mut PgConnection) -> Result<Vec<String>, ApiError> {
    let rows: Vec<(String, bool, bool, bool)> = sqlx::query_as(
        r#"SELECT c.relname, c.relforcerowsecurity, c.relrowsecurity,
             EXISTS (SELECT 1 FROM pg_constraint con
                      WHERE con.conrelid = c.oid AND con.contype = 'p')
           FROM pg_class c
           JOIN pg_namespace n ON n.oid = c.relnamespace
           WHERE n.nspname = 'public' AND c.relkind = 'r'
             AND EXISTS (SELECT 1 FROM pg_attribute a
                          WHERE a.attrelid = c.oid AND a.attname = 'tenant_id'
                            AND a.atttypid = 'uuid'::regtype
                            AND a.attnum > 0 AND NOT a.attisdropped)
           ORDER BY c.relname"#,
    )
    .fetch_all(&mut *conn)
    .await
    .map_err(db_err)?;
    let mut unsafe_tables: Vec<String> = Vec::new();
    let mut tables: Vec<String> = Vec::new();
    for (name, force_rls, rls_enabled, has_pk) in rows {
        if !rls_enabled || !force_rls {
            unsafe_tables.push(name);
            continue;
        }
        if has_pk && is_migration_table(&name) {
            tables.push(name);
        }
    }
    if !unsafe_tables.is_empty() {
        unsafe_tables.sort();
        return Err(ApiError(HttpError::plain(
            500,
            format!(
                "Tenant backup refused: tenant tables without FORCE ROW LEVEL SECURITY: {}",
                unsafe_tables.join(", ")
            ),
        )));
    }
    Ok(tables)
}

pub(super) fn quote_ident(name: &str) -> String {
    format!("\"{}\"", name.replace('"', "\"\""))
}

/// Existing mig_cap_* triggers (public schema): (trigger, table).
pub(super) async fn capture_triggers(
    conn: &mut PgConnection,
) -> Result<Vec<(String, String)>, ApiError> {
    sqlx::query_as(
        r#"SELECT tg.tgname, c.relname FROM pg_trigger tg
           JOIN pg_class c ON c.oid = tg.tgrelid
           JOIN pg_namespace n ON n.oid = c.relnamespace
           WHERE n.nspname = 'public' AND NOT tg.tgisinternal
             AND tg.tgname LIKE 'mig\_cap\_%'"#,
    )
    .fetch_all(&mut *conn)
    .await
    .map_err(db_err)
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used)]
mod tests {
    use super::*;
    #[test]
    fn iso_epoch() {
        assert_eq!(iso(0), "1970-01-01T00:00:00Z");
    }
    #[test]
    fn migration_table_classification() {
        assert!(is_migration_table("Product"));
        assert!(!is_migration_table("BackupJob"));
        assert!(!is_migration_table("TenantMigrationJob"));
        assert!(!is_migration_table("SecurityEventHourly"));
        assert!(!is_migration_table("PackingLock"));
        assert_eq!(quote_ident("a\"b"), "\"a\"\"b\"");
    }
}
