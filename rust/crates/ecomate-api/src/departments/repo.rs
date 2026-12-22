//! Department SQL (Node departments-drizzle.repository.ts).
//! "Department": tenant_id uuid, id/name/slug text, description text,
//! "isActive" boolean, TIMESTAMP(3) wall-clock UTC (schema/department.ts).
use super::dto::ApiError;
use ecomate_core::error::HttpError;
use serde_json::Value;
use sqlx::PgConnection;
use uuid::Uuid;

pub(super) fn db_err(e: sqlx::Error) -> ApiError {
    tracing::error!(error = %e, "departments query failed");
    ApiError(HttpError::internal())
}
/// Node rethrowMapped: 23505 -> P2002 -> service Conflict.
pub(super) fn unique_or_db_err(e: sqlx::Error, conflict_msg: &str) -> ApiError {
    if e.as_database_error()
        .and_then(|d| d.code())
        .is_some_and(|c| c == "23505")
    {
        return ApiError::conflict(conflict_msg.to_string());
    }
    db_err(e)
}

pub(super) const DEPT_JSON: &str = r#"jsonb_build_object(
 'tenantId',d.tenant_id,'id',d.id,'name',d.name,'slug',d.slug,
 'description',d.description,'isActive',d."isActive",
 'createdAt',to_char(d."createdAt",'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
 'updatedAt',to_char(d."updatedAt",'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))"#;

pub(super) async fn list(
    conn: &mut PgConnection,
    t: Uuid,
    page: i64,
    per_page: i64,
    is_active: Option<bool>,
) -> Result<(Vec<Value>, i64), ApiError> {
    let sql = format!(
        r#"SELECT {DEPT_JSON} AS j, count(*) OVER ()::bigint AS total
           FROM "Department" d
           WHERE d.tenant_id=$1::uuid
             AND ($2::boolean IS NULL OR d."isActive"=$2)
           ORDER BY d."createdAt" DESC, d.id DESC
           LIMIT $3 OFFSET $4"#
    );
    let rows: Vec<(Value, i64)> = sqlx::query_as(sqlx::AssertSqlSafe(sql.as_str()))
        .bind(t)
        .bind(is_active)
        .bind(per_page)
        .bind((page - 1) * per_page)
        .fetch_all(&mut *conn)
        .await
        .map_err(db_err)?;
    if let Some(first) = rows.first() {
        let total = first.1;
        return Ok((rows.into_iter().map(|r| r.0).collect(), total));
    }
    // Node: empty page still reports the real total via count query.
    let count: (i64,) = sqlx::query_as(
        r#"SELECT count(*)::bigint FROM "Department" d
           WHERE d.tenant_id=$1::uuid
             AND ($2::boolean IS NULL OR d."isActive"=$2)"#,
    )
    .bind(t)
    .bind(is_active)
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
        r#"SELECT {DEPT_JSON} AS j FROM "Department" d
           WHERE d.tenant_id=$1::uuid AND d.id=$2 LIMIT 1"#
    );
    let r: Option<(Value,)> = sqlx::query_as(sqlx::AssertSqlSafe(sql.as_str()))
        .bind(t)
        .bind(id)
        .fetch_optional(&mut *conn)
        .await
        .map_err(db_err)?;
    Ok(r.map(|x| x.0))
}

/// Existing id for a name (Node duplicate pre-check), if any.
pub(super) async fn id_by_name(
    conn: &mut PgConnection,
    t: Uuid,
    name: &str,
) -> Result<Option<String>, ApiError> {
    let r: Option<(String,)> = sqlx::query_as(
        r#"SELECT d.id FROM "Department" d
           WHERE d.tenant_id=$1::uuid AND d.name=$2 LIMIT 1"#,
    )
    .bind(t)
    .bind(name)
    .fetch_optional(&mut *conn)
    .await
    .map_err(db_err)?;
    Ok(r.map(|x| x.0))
}

pub(super) async fn exists(conn: &mut PgConnection, t: Uuid, id: &str) -> Result<bool, ApiError> {
    let r: Option<(String,)> = sqlx::query_as(
        r#"SELECT d.id FROM "Department" d
           WHERE d.tenant_id=$1::uuid AND d.id=$2 LIMIT 1"#,
    )
    .bind(t)
    .bind(id)
    .fetch_optional(&mut *conn)
    .await
    .map_err(db_err)?;
    Ok(r.is_some())
}
