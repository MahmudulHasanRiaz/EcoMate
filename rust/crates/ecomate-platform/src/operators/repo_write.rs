//! Operators write SQL (Node users.drizzle / users.writes.drizzle /
//! users.secrets.drizzle). Secret columns are never selected;
//! invite tokenHash is a write/WHERE bind only (SHA-256 computed
//! in Postgres, plaintext never stored or logged).

use serde_json::{Value, json};
use sqlx::PgConnection;

use super::dto::{UpdateUser, bad, conflict};
use super::repo::{OPERATOR_JSON, db_err};
use crate::error::ApiError;
use ecomate_core::error::HttpError;

fn not_found_user() -> ApiError {
    ApiError(HttpError::not_found("Platform user not found"))
}

/// Existence by id (id only).
pub async fn exists_by_id(conn: &mut PgConnection, id: &str) -> Result<bool, ApiError> {
    let row: Option<(String,)> =
        sqlx::query_as(r#"SELECT id::text FROM "PlatformUser" WHERE id::text = $1::text LIMIT 1"#)
            .bind(id)
            .fetch_optional(conn)
            .await
            .map_err(db_err)?;
    Ok(row.is_some())
}

/// Existence by email (id only).
pub async fn exists_by_email(conn: &mut PgConnection, email: &str) -> Result<bool, ApiError> {
    let row: Option<(String,)> = sqlx::query_as(
        r#"SELECT id::text FROM "PlatformUser" WHERE lower(email) = lower($1) LIMIT 1"#,
    )
    .bind(email)
    .fetch_optional(conn)
    .await
    .map_err(db_err)?;
    Ok(row.is_some())
}

/// Pending invites (Node listPendingInvites; tokenHash never read).
pub async fn list_invites(conn: &mut PgConnection) -> Result<Vec<Value>, ApiError> {
    let rows: Vec<(Value,)> = sqlx::query_as(
        r#"SELECT jsonb_build_object(
             'id', id::text, 'email', email, 'name', COALESCE(name, ''), 'role', role::text,
             'expiresAt', to_char("expiresAt" AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
             'createdAt', to_char("createdAt" AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')) AS j
           FROM "PlatformUserInvite"
           WHERE "usedAt" IS NULL AND "expiresAt" > (now() AT TIME ZONE 'UTC')
           ORDER BY "createdAt" DESC, id::text DESC"#,
    )
    .fetch_all(conn)
    .await
    .map_err(db_err)?;
    Ok(rows.into_iter().map(|r| r.0).collect())
}

/// Revoke invite (Node revokePlatformUserInvite).
pub async fn revoke_invite(conn: &mut PgConnection, id: &str) -> Result<(), ApiError> {
    let row: Option<(String, String)> = sqlx::query_as(
        r#"SELECT COALESCE(email, ''), role::text FROM "PlatformUserInvite" WHERE id::text = $1::text FOR UPDATE"#,
    )
    .bind(id)
    .fetch_optional(&mut *conn)
    .await
    .map_err(db_err)?;
    if row.is_none() {
        return Err(ApiError(HttpError::not_found("Invite not found")));
    }
    sqlx::query(r#"DELETE FROM "PlatformUserInvite" WHERE id::text = $1::text"#)
        .bind(id)
        .execute(conn)
        .await
        .map_err(db_err)?;
    Ok(())
}

/// Create/replace invite (Node createPlatformUserInvite). The
/// plaintext token is bound once; only its SHA-256 hex is stored.
pub async fn create_invite(
    conn: &mut PgConnection,
    email: &str,
    name: &str,
    role: &str,
    token: &str,
    created_by: &str,
) -> Result<Value, ApiError> {
    if exists_by_email(conn, email).await? {
        return Err(conflict("A platform user with this email exists"));
    }
    sqlx::query(r#"DELETE FROM "PlatformUserInvite" WHERE email = $1 AND "usedAt" IS NULL"#)
        .bind(email)
        .execute(&mut *conn)
        .await
        .map_err(db_err)?;
    let row: (Value,) = sqlx::query_as(
        r#"INSERT INTO "PlatformUserInvite"
             (id, email, name, role, "tokenHash", "expiresAt", "createdById", "createdAt")
           VALUES (gen_random_uuid()::text, $1, $2, $3::"PlatformUserRole",
                   encode(sha256(convert_to($4, 'UTF8')), 'hex'),
                   (now() AT TIME ZONE 'UTC') + interval '72 hours', $5,
                   (now() AT TIME ZONE 'UTC'))
           RETURNING jsonb_build_object(
             'id', id, 'email', email, 'name', name, 'role', role::text,
             'expiresAt', to_char("expiresAt" AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))"#,
    )
    .bind(email)
    .bind(name)
    .bind(role)
    .bind(token)
    .bind(created_by)
    .fetch_one(conn)
    .await
    .map_err(db_err)?;
    Ok(row.0)
}

/// Accept decision read (Node readPlatformInviteForAccept):
/// tokenHash WHERE-bind only. Returns (email,name,role,used,
/// expired,user_exists) or None for unknown token.
pub async fn invite_for_accept(
    conn: &mut PgConnection,
    token: &str,
) -> Result<Option<(String, String, String, bool, bool, bool)>, ApiError> {
    let row: Option<(String, String, String, bool, bool)> = sqlx::query_as(
        r#"SELECT COALESCE(email, ''), COALESCE(name, ''), role::text, ("usedAt" IS NOT NULL),
                  ("expiresAt" <= (now() AT TIME ZONE 'UTC'))
           FROM "PlatformUserInvite"
           WHERE "tokenHash" = encode(sha256(convert_to($1, 'UTF8')), 'hex')
           LIMIT 1"#,
    )
    .bind(token)
    .fetch_optional(&mut *conn)
    .await
    .map_err(db_err)?;
    let Some((email, name, role, used, expired)) = row else {
        return Ok(None);
    };
    let user_exists = exists_by_email(conn, &email).await?;
    Ok(Some((email, name, role, used, expired, user_exists)))
}

/// Stored domains setting (for adminUrl derivation; non-secret).
pub async fn domains_setting(conn: &mut PgConnection) -> Result<Option<Value>, ApiError> {
    let row: Option<(Value,)> =
        sqlx::query_as(r#"SELECT value FROM "PlatformSetting" WHERE key = 'domains' LIMIT 1"#)
            .fetch_optional(conn)
            .await
            .map_err(db_err)?;
    Ok(row.map(|r| match r.0 {
        Value::String(s) => serde_json::from_str(&s).unwrap_or(Value::Null),
        v => v,
    }))
}

/// Update pre-read: (name, role, status) FOR UPDATE.
pub async fn user_guard(
    conn: &mut PgConnection,
    id: &str,
) -> Result<Option<(String, String, String)>, ApiError> {
    sqlx::query_as(
        r#"SELECT COALESCE(name, ''), role::text, status::text FROM "PlatformUser"
           WHERE id::text = $1::text FOR UPDATE"#,
    )
    .bind(id)
    .fetch_optional(conn)
    .await
    .map_err(db_err)
}

/// Node updatePlatformUser guards + write. Caller must have
/// already refused the central-sync leg (role change / disable)
/// with the conditional seam, so this writes name-only or
/// no-op role/status patches exactly as Node.
pub async fn update_user(
    conn: &mut PgConnection,
    id: &str,
    actor_id: &str,
    dto: &UpdateUser,
) -> Result<Value, ApiError> {
    let Some((cur_name, cur_role, cur_status)) = user_guard(conn, id).await? else {
        return Err(not_found_user());
    };
    let _ = cur_name;
    let role_changed = dto.role.as_deref().is_some_and(|r| r != cur_role);
    let status_changed = dto.status.as_deref().is_some_and(|s| s != cur_status);
    if id == actor_id && (role_changed || status_changed) {
        return Err(bad("You cannot change your own role or status"));
    }
    if cur_role == "SUPERADMIN"
        && cur_status == "ACTIVE"
        && ((role_changed && dto.role.as_deref() != Some("SUPERADMIN"))
            || (status_changed && dto.status.as_deref() != Some("ACTIVE")))
    {
        let others: i64 = sqlx::query_scalar(
            r#"SELECT count(*) FROM "PlatformUser"
               WHERE role = 'SUPERADMIN' AND status = 'ACTIVE' AND id::text <> $1::text"#,
        )
        .bind(id)
        .fetch_one(&mut *conn)
        .await
        .map_err(db_err)?;
        if others == 0 {
            return Err(conflict("Cannot remove the last active superadmin"));
        }
    }
    let name = dto.name.as_ref().map(|n| n.trim().to_string());
    let sql = format!(
        r#"UPDATE "PlatformUser" u SET
             name = COALESCE($2, u.name),
             role = COALESCE($3::"PlatformUserRole", u.role),
             status = COALESCE($4::"PlatformUserStatus", u.status),
             "updatedAt" = (now() AT TIME ZONE 'UTC')
           WHERE u.id::text = $1::text
           RETURNING {OPERATOR_JSON}"#
    );
    let row: Option<(Value,)> = sqlx::query_as(sqlx::AssertSqlSafe(sql.as_str()))
        .bind(id)
        .bind(name.as_deref())
        .bind(dto.role.as_deref())
        .bind(dto.status.as_deref())
        .fetch_optional(conn)
        .await
        .map_err(db_err)?;
    row.map(|r| r.0).ok_or_else(not_found_user)
}

/// Delete guard read (Node remove pre-read).
pub async fn delete_guard(conn: &mut PgConnection, id: &str) -> Result<Option<String>, ApiError> {
    let row: Option<(String,)> = sqlx::query_as(
        r#"SELECT status::text FROM "PlatformUser" WHERE id::text = $1::text LIMIT 1"#,
    )
    .bind(id)
    .fetch_optional(conn)
    .await
    .map_err(db_err)?;
    Ok(row.map(|r| r.0))
}

/// Success body helper.
pub fn success() -> Value {
    json!({ "success": true })
}

/// Pre-write update guards (Node order: 404, self, last
/// superadmin) + whether the central sync leg is required
/// (role change -> roleSync; disable -> revokeAllSessions).
pub async fn update_precheck(
    conn: &mut PgConnection,
    id: &str,
    actor_id: &str,
    dto: &UpdateUser,
) -> Result<bool, ApiError> {
    let Some((_name, cur_role, cur_status)) = user_guard(conn, id).await? else {
        return Err(not_found_user());
    };
    let role_changed = dto.role.as_deref().is_some_and(|r| r != cur_role);
    let status_changed = dto.status.as_deref().is_some_and(|s| s != cur_status);
    if id == actor_id && (role_changed || status_changed) {
        return Err(bad("You cannot change your own role or status"));
    }
    if cur_role == "SUPERADMIN"
        && cur_status == "ACTIVE"
        && ((role_changed && dto.role.as_deref() != Some("SUPERADMIN"))
            || (status_changed && dto.status.as_deref() != Some("ACTIVE")))
    {
        let others: i64 = sqlx::query_scalar(
            r#"SELECT count(*) FROM "PlatformUser"
               WHERE role = 'SUPERADMIN' AND status = 'ACTIVE' AND id::text <> $1::text"#,
        )
        .bind(id)
        .fetch_one(conn)
        .await
        .map_err(db_err)?;
        if others == 0 {
            return Err(conflict("Cannot remove the last active superadmin"));
        }
    }
    Ok(role_changed || (status_changed && dto.status.as_deref() == Some("DISABLED")))
}
