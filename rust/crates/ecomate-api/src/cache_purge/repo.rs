//! Cache-purge SQL (Node cache-purge-drizzle.repository.ts).
use super::dto::ApiError;
use ecomate_core::error::HttpError;
use sqlx::PgConnection;
use uuid::Uuid;

pub(super) fn db_err(e: sqlx::Error) -> ApiError {
    tracing::error!(error = %e, "cache_purge query failed");
    ApiError(HttpError::internal())
}

/// Allowlisted non-secret SystemSetting read (cache_version /
/// storefront_url in Node); caller passes a fixed key only.
pub(super) async fn setting_value(
    conn: &mut PgConnection,
    t: Uuid,
    key: &str,
) -> Result<Option<String>, ApiError> {
    let r: Option<(String,)> = sqlx::query_as(
        r#"SELECT ss.value FROM "SystemSetting" ss
           WHERE ss.tenant_id=$1::uuid AND ss.key=$2 LIMIT 1"#,
    )
    .bind(t)
    .bind(key)
    .fetch_optional(&mut *conn)
    .await
    .map_err(db_err)?;
    Ok(r.map(|x| x.0))
}

/// Node bumpCacheVersion: read + upsert `cache_version` in the
/// caller's tx, SELECT ... FOR UPDATE so concurrent bumps
/// serialise. Next = max(now_ms, prev + 1), strictly increasing.
/// Key is fixed here — this repo can never write another setting.
pub(super) async fn bump_cache_version(
    conn: &mut PgConnection,
    t: Uuid,
) -> Result<String, ApiError> {
    let current: Option<(String,)> = sqlx::query_as(
        r#"SELECT ss.value FROM "SystemSetting" ss
           WHERE ss.tenant_id=$1::uuid AND ss.key='cache_version'
           FOR UPDATE"#,
    )
    .bind(t)
    .fetch_optional(&mut *conn)
    .await
    .map_err(db_err)?;
    let prev: Option<i64> = current
        .as_ref()
        .and_then(|(v,)| v.trim().parse::<i64>().ok());
    let now_ms = time::OffsetDateTime::now_utc().unix_timestamp_nanos() as i64 / 1_000_000;
    let next = now_ms.max(prev.map(|p| p + 1).unwrap_or(0)).to_string();
    let stored: Option<(String,)> = sqlx::query_as(
        r#"INSERT INTO "SystemSetting" AS ss
             (tenant_id, key, value, "updatedAt")
           VALUES ($1::uuid, 'cache_version', $2, (now() AT TIME ZONE 'UTC'))
           ON CONFLICT (tenant_id, key) DO UPDATE SET
             value = EXCLUDED.value,
             "updatedAt" = (now() AT TIME ZONE 'UTC')
           WHERE ss.tenant_id = $1::uuid
           RETURNING ss.value"#,
    )
    .bind(t)
    .bind(&next)
    .fetch_optional(&mut *conn)
    .await
    .map_err(db_err)?;
    match stored {
        Some((v,)) if v == next => Ok(next),
        _ => Err(db_err(sqlx::Error::RowNotFound)),
    }
}
