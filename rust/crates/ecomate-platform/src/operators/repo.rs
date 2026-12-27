//! Operators SQL over "PlatformUser" (column set from Node users
//! reads; verify against DDL at golden pass — labelled unknown).

use serde_json::Value;
use sqlx::PgConnection;

use crate::error::ApiError;
use ecomate_core::error::HttpError;

pub(super) fn db_err(e: sqlx::Error) -> ApiError {
    tracing::error!(error = %e, "operators query failed");
    ApiError(HttpError::internal())
}

pub(super) const OPERATOR_JSON: &str = r#"jsonb_build_object(
    'id', u.id::text, 'email', COALESCE(u.email, ''), 'name', COALESCE(u.name, ''), 'role', u.role::text,
    'status', u.status::text, 'avatarKey', u."avatarKey",
    'lastLoginAt', to_char(u."lastLoginAt" AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
    'createdAt', to_char(u."createdAt" AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
    'updatedAt', to_char(u."updatedAt" AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))"#;

/// List page + total.
pub async fn list_operators(
    conn: &mut PgConnection,
    page: i64,
    limit: i64,
    role: Option<&str>,
    status: Option<&str>,
    search_pattern: Option<&str>,
) -> Result<(Vec<Value>, i64), ApiError> {
    let sql = format!(
        r#"SELECT {json} AS j, count(*) OVER () AS total
           FROM "PlatformUser" u
           WHERE ($1::text IS NULL OR u.role::text = $1)
             AND ($2::text IS NULL OR u.status::text = $2)
             AND ($3::text IS NULL OR COALESCE(u.name, '') ILIKE $3 ESCAPE '\'
                  OR COALESCE(u.email, '') ILIKE $3 ESCAPE '\')
           ORDER BY u."createdAt" DESC, u.id::text DESC
           LIMIT $4 OFFSET $5"#,
        json = OPERATOR_JSON
    );
    let rows: Vec<(Value, i64)> = sqlx::query_as(sqlx::AssertSqlSafe(sql.as_str()))
        .bind(role)
        .bind(status)
        .bind(search_pattern)
        .bind(limit)
        .bind((page - 1) * limit)
        .fetch_all(conn)
        .await
        .map_err(db_err)?;
    let total = rows.first().map(|r| r.1).unwrap_or(0);
    Ok((rows.into_iter().map(|r| r.0).collect(), total))
}

/// Single operator.
pub async fn detail_operator(conn: &mut PgConnection, id: &str) -> Result<Option<Value>, ApiError> {
    // id::text both sides: PlatformUser.id is the central id
    // (32-char, not always a uuid) and may be uuid-typed in DDL;
    // a bare `u.id = $1` text bind 500s on uuid columns and a
    // Uuid parse 400s central ids (cycle-11 /users).
    let sql = format!(
        r#"SELECT {json} AS j FROM "PlatformUser" u WHERE u.id::text = $1::text LIMIT 1"#,
        json = OPERATOR_JSON
    );
    let row: Option<(Value,)> = sqlx::query_as(sqlx::AssertSqlSafe(sql.as_str()))
        .bind(id)
        .fetch_optional(conn)
        .await
        .map_err(db_err)?;
    Ok(row.map(|r| r.0))
}
