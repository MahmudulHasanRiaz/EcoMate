//! Auth-me SQL over "PlatformUser" (own row only, id = central
//! user id). Credential material is never selected: Better Auth
//! owns it in the central auth service.

use serde_json::Value;
use sqlx::PgConnection;

use super::dto::MePatch;
use crate::error::ApiError;
use crate::rowjson::{db_err, fetch_json_one, wall_now};

const ME_JSON: &str = r#"jsonb_build_object(
    'id', u.id::text, 'email', u.email, 'name', u.name,
    'role', u.role::text, 'status', u.status::text,
    'avatarKey', u."avatarKey",
    'lastLoginAt', to_char(u."lastLoginAt" AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
    'createdAt', to_char(u."createdAt" AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
    'updatedAt', to_char(u."updatedAt" AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))"#;

pub async fn me_by_id(conn: &mut PgConnection, id: &str) -> Result<Option<Value>, ApiError> {
    let sql = format!(
        r#"SELECT {ME_JSON} AS j FROM "PlatformUser" u WHERE u.id::text = $1::text LIMIT 1"#
    );
    fetch_json_one(conn, &sql, &[Some(id.to_string())]).await
}

/// Update own name/avatarKey; None = no PlatformUser row.
pub async fn update_me(
    conn: &mut PgConnection,
    id: &str,
    patch: &MePatch,
) -> Result<Option<Value>, ApiError> {
    if me_by_id(conn, id).await?.is_none() {
        return Ok(None);
    }
    sqlx::query(
        r#"UPDATE "PlatformUser" SET
             name = COALESCE($2, name),
             "avatarKey" = CASE WHEN $3 THEN $4 ELSE "avatarKey" END,
             "updatedAt" = $5::timestamp
           WHERE id::text = $1::text"#,
    )
    .bind(id)
    .bind(patch.name.as_deref())
    .bind(patch.avatar_key.is_some())
    .bind(patch.avatar_key.as_ref().and_then(|v| v.as_deref()))
    .bind(wall_now())
    .execute(&mut *conn)
    .await
    .map_err(db_err)?;
    me_by_id(conn, id).await
}
