//! Cache-purge SQL (Node cache-purge-drizzle.repository.ts reads).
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
