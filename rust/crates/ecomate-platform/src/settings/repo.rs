//! Settings SQL: allowlisted non-secret keys only (defence in depth:
//! a mis-wired caller cannot select a secret-bearing row).

use serde_json::Value;
use sqlx::PgConnection;

use super::dto::is_non_secret;
use crate::error::ApiError;
use ecomate_core::error::HttpError;

fn db_err(e: sqlx::Error) -> ApiError {
    tracing::error!(error = %e, "settings query failed");
    ApiError(HttpError::internal())
}

/// One allowlisted setting value, or null when absent.
pub async fn setting_value(conn: &mut PgConnection, key: &str) -> Result<Value, ApiError> {
    if !is_non_secret(key) {
        return Err(ApiError(HttpError::internal()));
    }
    let row: Option<(Value,)> =
        sqlx::query_as(r#"SELECT value FROM "PlatformSetting" WHERE key = $1 LIMIT 1"#)
            .bind(key)
            .fetch_optional(conn)
            .await
            .map_err(db_err)?;
    Ok(row.map(|r| r.0).unwrap_or(Value::Null))
}

/// All allowlisted non-secret settings as key -> value map.
pub async fn non_secret_settings(
    conn: &mut PgConnection,
) -> Result<serde_json::Map<String, Value>, ApiError> {
    let rows: Vec<(String, Value)> = sqlx::query_as(
        r#"SELECT key, value FROM "PlatformSetting"
           WHERE key = ANY($1) ORDER BY key"#,
    )
    .bind(&super::dto::NON_SECRET_KEYS[..])
    .fetch_all(conn)
    .await
    .map_err(db_err)?;
    Ok(rows.into_iter().collect())
}
