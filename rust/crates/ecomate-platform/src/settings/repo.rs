//! Settings SQL: allowlisted PlatformSetting keys only (defence in
//! depth: a mis-wired caller cannot select or write another row).
//! Secret rows are loaded for in-memory decryption/public views
//! and written back encrypted (secret.rs); raw secret values never
//! leave this module's callers.

use serde_json::{Map, Value};
use sqlx::PgConnection;

use super::dto::{NON_SECRET_KEYS, SECRET_KEYS, is_setting_key};
use super::secret;
use super::value::Rows;
use crate::error::ApiError;
use ecomate_core::error::HttpError;

fn db_err(e: sqlx::Error) -> ApiError {
    tracing::error!(error = %e, "settings query failed");
    ApiError(HttpError::internal())
}

/// All settings rows (+ `domains` for public host derivation),
/// secret fields decrypted in memory (fail-closed per secret.rs).
/// Node caches at boot; this port reads per request inside the
/// audit-mandatory platform tx, so console writes are visible
/// immediately and direct DB edits need no restart.
pub async fn load_rows(conn: &mut PgConnection) -> Result<Rows, ApiError> {
    let mut keys: Vec<&str> = NON_SECRET_KEYS
        .iter()
        .chain(SECRET_KEYS.iter())
        .copied()
        .collect();
    keys.push("domains");
    let rows: Vec<(String, Value)> =
        sqlx::query_as(r#"SELECT key, value FROM "PlatformSetting" WHERE key = ANY($1)"#)
            .bind(&keys[..])
            .fetch_all(conn)
            .await
            .map_err(db_err)?;
    let cipher = secret::cipher();
    let mut map = Map::new();
    for (key, mut value) in rows {
        // Legacy string rows: JSON-parse when possible (Node
        // settings.drizzle value coercion).
        if let Value::String(s) = &value
            && let Ok(parsed) = serde_json::from_str::<Value>(s)
        {
            value = parsed;
        }
        if SECRET_KEYS.contains(&key.as_str()) {
            secret::decrypt_row(&key, &mut value, cipher.as_ref());
        }
        map.insert(key, value);
    }
    Ok(map)
}

/// Upsert one allowlisted setting (Node upsert*Setting SQL).
/// `value` must already be encrypted for secret keys.
pub async fn upsert(conn: &mut PgConnection, key: &str, value: &Value) -> Result<(), ApiError> {
    if !is_setting_key(key) {
        return Err(ApiError(HttpError::internal()));
    }
    sqlx::query(
        r#"INSERT INTO "PlatformSetting" (key, value, "updatedAt")
           VALUES ($1, $2::jsonb, now())
           ON CONFLICT (key) DO UPDATE
           SET value = EXCLUDED.value, "updatedAt" = EXCLUDED."updatedAt""#,
    )
    .bind(key)
    .bind(value)
    .execute(conn)
    .await
    .map_err(db_err)?;
    Ok(())
}

/// One non-secret setting value, or null when absent (used by
/// internal organization-limit + subscription invoices).
pub async fn setting_value(conn: &mut PgConnection, key: &str) -> Result<Value, ApiError> {
    if !NON_SECRET_KEYS.contains(&key) {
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
