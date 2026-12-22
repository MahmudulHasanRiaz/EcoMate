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
#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used)]
mod tests {
    use super::*;
    #[test]
    fn iso_epoch() {
        assert_eq!(iso(0), "1970-01-01T00:00:00Z");
    }
}
