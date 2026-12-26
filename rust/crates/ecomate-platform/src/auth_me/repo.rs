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
    me_by_id_or_email(conn, id, "").await
}

/// Social session central id can differ from PlatformUser row id
/// (same email): match id first, then email (seam parity).
pub async fn me_by_id_or_email(
    conn: &mut PgConnection,
    id: &str,
    email: &str,
) -> Result<Option<Value>, ApiError> {
    let sql = format!(
        r#"SELECT {ME_JSON} AS j FROM "PlatformUser" u
           WHERE u.id::text = $1::text OR ($2 <> '' AND lower(u.email) = lower($2))
           ORDER BY (u.id::text = $1::text) DESC LIMIT 1"#
    );
    fetch_json_one(conn, &sql, &[Some(id.to_string()), Some(email.to_string())]).await
}

/// Update own name/avatarKey; None = no PlatformUser row.
pub async fn update_me(
    conn: &mut PgConnection,
    id: &str,
    email: &str,
    patch: &MePatch,
) -> Result<Option<Value>, ApiError> {
    let Some(current) = me_by_id_or_email(conn, id, email).await? else {
        return Ok(None);
    };
    let row_id = current["id"].as_str().unwrap_or(id).to_string();
    // avatarAssetId -> MediaAsset.objectKey (console contract).
    let mut avatar_key = patch.avatar_key.clone();
    if let Some(asset) = &patch.avatar_asset_id {
        avatar_key = Some(match asset {
            None => None,
            Some(asset_id) => {
                let row = fetch_json_one(
                    conn,
                    "SELECT jsonb_build_object('objectKey', \"objectKey\") AS j \
                     FROM \"MediaAsset\" WHERE id::text = $1::text LIMIT 1",
                    &[Some(asset_id.clone())],
                )
                .await?;
                row.and_then(|r| r["objectKey"].as_str().map(str::to_string))
            }
        });
    }
    sqlx::query(
        r#"UPDATE "PlatformUser" SET
             name = COALESCE($2, name),
             "avatarKey" = CASE WHEN $3 THEN $4 ELSE "avatarKey" END,
             "updatedAt" = $5::timestamp
           WHERE id::text = $1::text"#,
    )
    .bind(&row_id)
    .bind(patch.name.as_deref())
    .bind(avatar_key.is_some())
    .bind(avatar_key.as_ref().and_then(|v| v.as_deref()))
    .bind(wall_now())
    .execute(&mut *conn)
    .await
    .map_err(db_err)?;
    me_by_id(conn, &row_id).await
}

/// Stamp lastLoginAt for the authenticated operator (login is
/// central-auth, so nothing else updates this column — profile
/// showed a months-old date). Throttled: only when null or
/// older than 5 minutes. Returns the fresh row when stamped.
pub async fn touch_last_login(
    conn: &mut PgConnection,
    id: &str,
    email: &str,
) -> Result<Option<Value>, ApiError> {
    let Some(current) = me_by_id_or_email(conn, id, email).await? else {
        return Ok(None);
    };
    let row_id = current["id"].as_str().unwrap_or(id).to_string();
    let stamped = sqlx::query(
        r#"UPDATE "PlatformUser" SET "lastLoginAt" = $2::timestamp
           WHERE id::text = $1::text
             AND ("lastLoginAt" IS NULL
                  OR "lastLoginAt" < $2::timestamp - interval '5 minutes')"#,
    )
    .bind(&row_id)
    .bind(wall_now())
    .execute(&mut *conn)
    .await
    .map_err(db_err)?;
    if stamped.rows_affected() > 0 {
        me_by_id(conn, &row_id).await
    } else {
        Ok(Some(current))
    }
}
