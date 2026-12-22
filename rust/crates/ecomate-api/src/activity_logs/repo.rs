//! Activity-log SQL (Node activity-logs-drizzle.repository.ts
//! reads: list/actors/categories, AdminActivityLog full row).
use super::dto::{ApiError, escape_like};
use ecomate_core::error::HttpError;
use serde_json::Value;
use sqlx::PgConnection;
use uuid::Uuid;

pub(super) fn db_err(e: sqlx::Error) -> ApiError {
    tracing::error!(error = %e, "activity_logs query failed");
    ApiError(HttpError::internal())
}

pub(super) const LOG_JSON: &str = r#"jsonb_build_object(
 'tenantId',a.tenant_id::text,'id',a.id,'actorUserId',a."actorUserId",
 'actorName',a."actorName",'actorEmail',a."actorEmail",
 'actorRole',a."actorRole",'action',a.action,'category',a.category,
 'entityType',a."entityType",'entityId',a."entityId",
 'entityLabel',a."entityLabel",'summary',a.summary,'method',a.method,
 'path',a.path,'statusCode',a."statusCode",'ipAddress',a."ipAddress",
 'userAgent',a."userAgent",'metadata',a.metadata,
 'createdAt',to_char(a."createdAt",'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))"#;

pub(super) struct ListFilters<'a> {
    pub search: Option<&'a str>,
    pub actor_user_id: Option<&'a str>,
    pub category: Option<&'a str>,
    pub entity_type: Option<&'a str>,
    pub from_wall: Option<String>,
    pub to_wall: Option<String>,
}

pub(super) async fn list(
    conn: &mut PgConnection,
    t: Uuid,
    f: &ListFilters<'_>,
    limit: i64,
    offset: i64,
) -> Result<(Vec<Value>, i64), ApiError> {
    // Truthy checks only, exactly as Node (empty string = absent).
    fn truthy(v: Option<&str>) -> Option<&str> {
        v.filter(|s| !s.is_empty())
    }
    let search = f.search.map(str::trim).filter(|s| !s.is_empty());
    let pattern = search.map(|s| format!("%{}%", escape_like(s)));
    let where_sql = r#"a.tenant_id=$1::uuid
      AND ($2::text IS NULL OR a."actorUserId"=$2)
      AND ($3::text IS NULL OR a.category=$3)
      AND ($4::text IS NULL OR a."entityType"=$4)
      AND ($5::text IS NULL OR a."createdAt" >= $5::timestamp)
      AND ($6::text IS NULL OR a."createdAt" <= $6::timestamp)
      AND ($7::text IS NULL OR (
        a.summary ILIKE $7 ESCAPE '\' OR a."actorName" ILIKE $7 ESCAPE '\'
        OR a."actorEmail" ILIKE $7 ESCAPE '\'
        OR a."entityLabel" ILIKE $7 ESCAPE '\'
        OR a."entityId" ILIKE $7 ESCAPE '\'
        OR a.action ILIKE $7 ESCAPE '\'))"#;
    let count_sql =
        format!(r#"SELECT count(*)::bigint FROM "AdminActivityLog" a WHERE {where_sql}"#);
    let count: (i64,) = sqlx::query_as(sqlx::AssertSqlSafe(count_sql.as_str()))
        .bind(t)
        .bind(truthy(f.actor_user_id))
        .bind(truthy(f.category))
        .bind(truthy(f.entity_type))
        .bind(&f.from_wall)
        .bind(&f.to_wall)
        .bind(&pattern)
        .fetch_one(&mut *conn)
        .await
        .map_err(db_err)?;
    let sql = format!(
        r#"SELECT {LOG_JSON} AS j FROM "AdminActivityLog" a
           WHERE {where_sql}
           ORDER BY a."createdAt" DESC, a.id DESC LIMIT $8 OFFSET $9"#
    );
    let rows: Vec<(Value,)> = sqlx::query_as(sqlx::AssertSqlSafe(sql.as_str()))
        .bind(t)
        .bind(truthy(f.actor_user_id))
        .bind(truthy(f.category))
        .bind(truthy(f.entity_type))
        .bind(&f.from_wall)
        .bind(&f.to_wall)
        .bind(&pattern)
        .bind(limit)
        .bind(offset)
        .fetch_all(&mut *conn)
        .await
        .map_err(db_err)?;
    Ok((rows.into_iter().map(|r| r.0).collect(), count.0))
}

pub(super) async fn actors(conn: &mut PgConnection, t: Uuid) -> Result<Vec<Value>, ApiError> {
    let rows: Vec<(Value,)> = sqlx::query_as(
        r#"SELECT jsonb_build_object('userId',a."actorUserId",
             'name',a."actorName",'email',a."actorEmail",
             'count',count(*)::bigint) AS j
           FROM "AdminActivityLog" a
           WHERE a.tenant_id=$1::uuid AND a."actorUserId" IS NOT NULL
           GROUP BY a."actorUserId", a."actorName", a."actorEmail"
           ORDER BY count(*) DESC, a."actorUserId" ASC,
                    a."actorName" ASC, a."actorEmail" ASC NULLS LAST
           LIMIT 200"#,
    )
    .bind(t)
    .fetch_all(&mut *conn)
    .await
    .map_err(db_err)?;
    Ok(rows.into_iter().map(|r| r.0).collect())
}

pub(super) async fn categories(conn: &mut PgConnection, t: Uuid) -> Result<Vec<Value>, ApiError> {
    let rows: Vec<(Value,)> = sqlx::query_as(
        r#"SELECT jsonb_build_object('category',a.category,
             'count',count(*)::bigint) AS j
           FROM "AdminActivityLog" a
           WHERE a.tenant_id=$1::uuid
           GROUP BY a.category
           ORDER BY count(*) DESC, a.category ASC"#,
    )
    .bind(t)
    .fetch_all(&mut *conn)
    .await
    .map_err(db_err)?;
    Ok(rows.into_iter().map(|r| r.0).collect())
}
