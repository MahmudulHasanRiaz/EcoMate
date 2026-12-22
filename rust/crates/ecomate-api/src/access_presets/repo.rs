//! Access-preset SQL (Node access-presets-drizzle.repository.ts).
//! "AccessPreset": tenant_id uuid, id/name text, description text,
//! permissions text[] (Node plain-binds the JS array; pg array
//! literal), "isSystem" boolean, TIMESTAMP(3) wall UTC.
use super::dto::ApiError;
use ecomate_core::error::HttpError;
use serde_json::Value;
use sqlx::PgConnection;
use uuid::Uuid;

pub(super) fn db_err(e: sqlx::Error) -> ApiError {
    tracing::error!(error = %e, "access-presets query failed");
    ApiError(HttpError::internal())
}

pub(super) const PRESET_JSON: &str = r#"jsonb_build_object(
 'tenantId',ap.tenant_id,'id',ap.id,'name',ap.name,
 'description',ap.description,'permissions',ap.permissions,
 'isSystem',ap."isSystem",
 'createdAt',to_char(ap."createdAt",'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
 'updatedAt',to_char(ap."updatedAt",'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))"#;

pub(super) async fn list(
    conn: &mut PgConnection,
    t: Uuid,
    page: i64,
    per_page: i64,
    search: Option<&str>,
) -> Result<(Vec<Value>, i64), ApiError> {
    // Node: search truthy -> ILIKE on name/description, escaped.
    let pattern = search
        .filter(|s| !s.is_empty())
        .map(|s| format!("%{}%", super::dto::escape_like(s)));
    let sql = format!(
        r#"SELECT {PRESET_JSON} AS j, count(*) OVER ()::bigint AS total
           FROM "AccessPreset" ap
           WHERE ap.tenant_id=$1::uuid
             AND ($2::text IS NULL
                  OR ap.name ILIKE $2 ESCAPE '\'
                  OR ap.description ILIKE $2 ESCAPE '\')
           ORDER BY ap."createdAt" DESC, ap.id DESC
           LIMIT $3 OFFSET $4"#
    );
    let rows: Vec<(Value, i64)> = sqlx::query_as(sqlx::AssertSqlSafe(sql.as_str()))
        .bind(t)
        .bind(&pattern)
        .bind(per_page)
        .bind((page - 1) * per_page)
        .fetch_all(&mut *conn)
        .await
        .map_err(db_err)?;
    if let Some(first) = rows.first() {
        let total = first.1;
        return Ok((rows.into_iter().map(|r| r.0).collect(), total));
    }
    // Node recounts only when page > 1; total is the same either way.
    let count: (i64,) = sqlx::query_as(
        r#"SELECT count(*)::bigint FROM "AccessPreset" ap
           WHERE ap.tenant_id=$1::uuid
             AND ($2::text IS NULL
                  OR ap.name ILIKE $2 ESCAPE '\'
                  OR ap.description ILIKE $2 ESCAPE '\')"#,
    )
    .bind(t)
    .bind(&pattern)
    .fetch_one(&mut *conn)
    .await
    .map_err(db_err)?;
    Ok((Vec::new(), count.0))
}

pub(super) async fn one(
    conn: &mut PgConnection,
    t: Uuid,
    id: &str,
) -> Result<Option<Value>, ApiError> {
    let sql = format!(
        r#"SELECT {PRESET_JSON} AS j FROM "AccessPreset" ap
           WHERE ap.tenant_id=$1::uuid AND ap.id=$2 LIMIT 1"#
    );
    let r: Option<(Value,)> = sqlx::query_as(sqlx::AssertSqlSafe(sql.as_str()))
        .bind(t)
        .bind(id)
        .fetch_optional(&mut *conn)
        .await
        .map_err(db_err)?;
    Ok(r.map(|x| x.0))
}

/// (name, isSystem) for the built-in-preset guards, if present.
pub(super) async fn name_and_system(
    conn: &mut PgConnection,
    t: Uuid,
    id: &str,
) -> Result<Option<(String, bool)>, ApiError> {
    sqlx::query_as(
        r#"SELECT ap.name, ap."isSystem" FROM "AccessPreset" ap
           WHERE ap.tenant_id=$1::uuid AND ap.id=$2 LIMIT 1"#,
    )
    .bind(t)
    .bind(id)
    .fetch_optional(&mut *conn)
    .await
    .map_err(db_err)
}

pub(super) async fn id_by_name(
    conn: &mut PgConnection,
    t: Uuid,
    name: &str,
) -> Result<Option<String>, ApiError> {
    let r: Option<(String,)> = sqlx::query_as(
        r#"SELECT ap.id FROM "AccessPreset" ap
           WHERE ap.tenant_id=$1::uuid AND ap.name=$2 LIMIT 1"#,
    )
    .bind(t)
    .bind(name)
    .fetch_optional(&mut *conn)
    .await
    .map_err(db_err)?;
    Ok(r.map(|x| x.0))
}
