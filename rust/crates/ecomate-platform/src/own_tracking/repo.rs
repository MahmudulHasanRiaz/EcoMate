//! Own-tracking SQL legs (platform DB): the two PlatformSetting
//! rows this module owns/reads (`own_tracking`, `ad_tracking`).
//! Values carry encrypted secrets — selected only into memory,
//! decrypted by handlers, never returned or logged.

use serde_json::Value;
use sqlx::PgConnection;

use super::dto::{AD_TRACKING_KEY, OWN_TRACKING_KEY};
use crate::error::ApiError;
use crate::rowjson::fetch_json_one;

/// Both setting values (null when absent). Legacy string rows
/// JSON-parsed (Node ownTrackingSettingValue coercion).
pub async fn load_values(conn: &mut PgConnection) -> Result<(Value, Value), ApiError> {
    let row = fetch_json_one(
        conn,
        "SELECT jsonb_build_object(\
         'own', (SELECT value FROM \"PlatformSetting\" WHERE key = $1 LIMIT 1), \
         'ad', (SELECT value FROM \"PlatformSetting\" WHERE key = $2 LIMIT 1))",
        &[
            Some(OWN_TRACKING_KEY.to_string()),
            Some(AD_TRACKING_KEY.to_string()),
        ],
    )
    .await?;
    let coerce = |v: &Value| -> Value {
        match v {
            Value::String(s) => serde_json::from_str(s).unwrap_or(Value::Null),
            other => other.clone(),
        }
    };
    Ok(match row {
        Some(r) => (coerce(&r["own"]), coerce(&r["ad"])),
        None => (Value::Null, Value::Null),
    })
}

/// Upsert own_tracking (value pre-encrypted by caller; Node
/// upsertOwnTrackingSetting).
pub async fn upsert_own(conn: &mut PgConnection, value: &Value) -> Result<(), ApiError> {
    sqlx::query(
        "INSERT INTO \"PlatformSetting\" (key, value, \"updatedAt\") \
         VALUES ($1, $2::jsonb, now()) \
         ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, \
         \"updatedAt\" = EXCLUDED.\"updatedAt\"",
    )
    .bind(OWN_TRACKING_KEY)
    .bind(value.to_string())
    .execute(&mut *conn)
    .await
    .map_err(crate::rowjson::db_err)?;
    Ok(())
}
