//! Courier SQL (Node courier-drizzle.repository.ts secret read).
//! SECRET STRICT: value returned only to the handler for the
//! outbound Hoorin call; never logged, never in a response.
use super::dto::ApiError;
use ecomate_core::error::HttpError;
use sqlx::PgConnection;
use uuid::Uuid;

pub(super) fn db_err(e: sqlx::Error) -> ApiError {
    tracing::error!(error = %e, "courier_extra query failed");
    ApiError(HttpError::internal())
}

pub(super) async fn hoorin_api_key(
    conn: &mut PgConnection,
    t: Uuid,
) -> Result<Option<String>, ApiError> {
    let r: Option<(String,)> = sqlx::query_as(
        r#"SELECT value FROM "SystemSetting"
           WHERE tenant_id=$1::uuid AND key=$2 LIMIT 1"#,
    )
    .bind(t)
    .bind("courier_hoorin_api_key")
    .fetch_optional(&mut *conn)
    .await
    .map_err(db_err)?;
    Ok(r.map(|x| x.0))
}
