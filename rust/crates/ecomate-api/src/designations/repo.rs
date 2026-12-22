//! Designation SQL (Node designations-drizzle.repository.ts).
//! "Designation": tenant_id uuid, id/name/slug text, level integer,
//! "isActive" boolean, TIMESTAMP(3) wall-clock UTC.
use super::dto::ApiError;
use ecomate_core::error::HttpError;
use serde_json::Value;
use sqlx::PgConnection;
use uuid::Uuid;

pub(super) fn db_err(e: sqlx::Error) -> ApiError {
    tracing::error!(error = %e, "designations query failed");
    ApiError(HttpError::internal())
}
/// Node rethrowUniqueAsP2002 -> service Conflict.
pub(super) fn unique_or_db_err(e: sqlx::Error, conflict_msg: &str) -> ApiError {
    if e.as_database_error()
        .and_then(|d| d.code())
        .is_some_and(|c| c == "23505")
    {
        return ApiError::conflict(conflict_msg.to_string());
    }
    db_err(e)
}

pub(super) const DESIG_JSON: &str = r#"jsonb_build_object(
 'tenantId',d.tenant_id,'id',d.id,'name',d.name,'slug',d.slug,
 'level',d.level,'isActive',d."isActive",
 'createdAt',to_char(d."createdAt",'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
 'updatedAt',to_char(d."updatedAt",'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))"#;

pub(super) async fn list(conn: &mut PgConnection, t: Uuid) -> Result<Vec<Value>, ApiError> {
    let sql = format!(
        r#"SELECT {DESIG_JSON} AS j FROM "Designation" d
           WHERE d.tenant_id=$1::uuid
           ORDER BY d.level ASC, d.id ASC"#
    );
    let rows: Vec<(Value,)> = sqlx::query_as(sqlx::AssertSqlSafe(sql.as_str()))
        .bind(t)
        .fetch_all(&mut *conn)
        .await
        .map_err(db_err)?;
    Ok(rows.into_iter().map(|r| r.0).collect())
}

pub(super) async fn one(
    conn: &mut PgConnection,
    t: Uuid,
    id: &str,
) -> Result<Option<Value>, ApiError> {
    let sql = format!(
        r#"SELECT {DESIG_JSON} AS j FROM "Designation" d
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

pub(super) async fn id_by_name(
    conn: &mut PgConnection,
    t: Uuid,
    name: &str,
) -> Result<Option<String>, ApiError> {
    let r: Option<(String,)> = sqlx::query_as(
        r#"SELECT d.id FROM "Designation" d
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
        r#"SELECT d.id FROM "Designation" d
           WHERE d.tenant_id=$1::uuid AND d.id=$2 LIMIT 1"#,
    )
    .bind(t)
    .bind(id)
    .fetch_optional(&mut *conn)
    .await
    .map_err(db_err)?;
    Ok(r.is_some())
}
