//! Blocked-entry SQL (Node blocked-entries-drizzle.repository.ts).
//! "BlockedIp"/"BlockedPhone": tenant_id uuid, id text assumed
//! (randomUUID binds), TIMESTAMP(3) wall UTC, unique (tenant_id,ip)
//! / (tenant_id,phone) for the upserts.
use super::dto::ApiError;
use ecomate_core::error::HttpError;
use serde_json::Value;
use sqlx::PgConnection;
use uuid::Uuid;

pub(super) fn db_err(e: sqlx::Error) -> ApiError {
    tracing::error!(error = %e, "blocked-entries query failed");
    ApiError(HttpError::internal())
}

const TS: &str = "'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"'";
/// Full BlockedIpRow shape (create return).
pub(super) fn ip_row_json() -> String {
    format!(
        r#"jsonb_build_object(
 'tenantId',b.tenant_id,'id',b.id,'ip',b.ip,'blockType',b."blockType",
 'reason',b.reason,'blockedAt',to_char(b."blockedAt",{TS}),
 'blockedBy',b."blockedBy",'isActive',b."isActive",
 'whitelisted',b.whitelisted,'autoBlocked',b."autoBlocked",
 'expiresAt',CASE WHEN b."expiresAt" IS NULL THEN NULL
   ELSE to_char(b."expiresAt",{TS}) END,
 'createdAt',to_char(b."createdAt",{TS}),
 'updatedAt',to_char(b."updatedAt",{TS}))"#
    )
}
/// Full BlockedPhoneRow shape (create return).
pub(super) fn phone_row_json() -> String {
    format!(
        r#"jsonb_build_object(
 'tenantId',b.tenant_id,'id',b.id,'phone',b.phone,
 'reason',b.reason,'blockedAt',to_char(b."blockedAt",{TS}),
 'blockedBy',b."blockedBy",'isActive',b."isActive",
 'whitelisted',b.whitelisted,'autoBlocked',b."autoBlocked",
 'expiresAt',CASE WHEN b."expiresAt" IS NULL THEN NULL
   ELSE to_char(b."expiresAt",{TS}) END,
 'createdAt',to_char(b."createdAt",{TS}),
 'updatedAt',to_char(b."updatedAt",{TS}))"#
    )
}
/// findAll entry shape for IPs (service mapping).
fn ip_entry_json() -> String {
    format!(
        r#"jsonb_build_object(
 'id',b.id,'entryType','ip','ip',b.ip,'value',b.ip,
 'blockType',b."blockType",'reason',b.reason,
 'blockedAt',to_char(b."blockedAt",{TS}),'blockedBy',b."blockedBy",
 'isActive',b."isActive",'whitelisted',b.whitelisted,
 'autoBlocked',b."autoBlocked",
 'expiresAt',CASE WHEN b."expiresAt" IS NULL THEN NULL
   ELSE to_char(b."expiresAt",{TS}) END)"#
    )
}
/// findAll entry shape for phones (blockType forced 'order').
fn phone_entry_json() -> String {
    format!(
        r#"jsonb_build_object(
 'id',b.id,'entryType','phone','value',b.phone,
 'blockType','order','reason',b.reason,
 'blockedAt',to_char(b."blockedAt",{TS}),'blockedBy',b."blockedBy",
 'isActive',b."isActive",'whitelisted',b.whitelisted,
 'autoBlocked',b."autoBlocked",
 'expiresAt',CASE WHEN b."expiresAt" IS NULL THEN NULL
   ELSE to_char(b."expiresAt",{TS}) END)"#
    )
}

/// Node listEntries: each type LIMIT 1001, blockedAt/id DESC,
/// optional ILIKE pattern (no ESCAPE clause in Node; backslash is
/// the PG default escape, matching the escaped pattern).
pub(super) async fn list_entries(
    conn: &mut PgConnection,
    t: Uuid,
    include_ip: bool,
    include_phone: bool,
    pattern: Option<&str>,
) -> Result<(Vec<Value>, Vec<Value>), ApiError> {
    let mut ips = Vec::new();
    if include_ip {
        let sql = format!(
            r#"SELECT {} AS j FROM "BlockedIp" b
               WHERE b.tenant_id=$1::uuid
                 AND ($2::text IS NULL OR b.ip ILIKE $2)
               ORDER BY b."blockedAt" DESC, b.id DESC LIMIT 1001"#,
            ip_entry_json()
        );
        let rows: Vec<(Value,)> = sqlx::query_as(sqlx::AssertSqlSafe(sql.as_str()))
            .bind(t)
            .bind(pattern)
            .fetch_all(&mut *conn)
            .await
            .map_err(db_err)?;
        ips = rows.into_iter().map(|r| r.0).collect();
    }
    let mut phones = Vec::new();
    if include_phone {
        let sql = format!(
            r#"SELECT {} AS j FROM "BlockedPhone" b
               WHERE b.tenant_id=$1::uuid
                 AND ($2::text IS NULL OR b.phone ILIKE $2)
               ORDER BY b."blockedAt" DESC, b.id DESC LIMIT 1001"#,
            phone_entry_json()
        );
        let rows: Vec<(Value,)> = sqlx::query_as(sqlx::AssertSqlSafe(sql.as_str()))
            .bind(t)
            .bind(pattern)
            .fetch_all(&mut *conn)
            .await
            .map_err(db_err)?;
        phones = rows.into_iter().map(|r| r.0).collect();
    }
    Ok((ips, phones))
}
