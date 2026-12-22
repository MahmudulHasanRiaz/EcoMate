//! HR-schedule SQL (Node hr-schedule-drizzle.repository.ts).
use super::dto::ApiError;
use ecomate_core::error::HttpError;
use serde_json::Value;
use sqlx::PgConnection;
use uuid::Uuid;

pub(super) fn db_err(e: sqlx::Error) -> ApiError {
    tracing::error!(error = %e, "hr_schedule query failed");
    ApiError(HttpError::internal())
}

pub(super) async fn employee_exists(
    conn: &mut PgConnection,
    t: Uuid,
    id: &str,
) -> Result<bool, ApiError> {
    let r: Option<(i32,)> = sqlx::query_as(
        r#"SELECT 1 FROM "Employee" e
           WHERE e.tenant_id=$1::uuid AND e.id=$2 LIMIT 1"#,
    )
    .bind(t)
    .bind(id)
    .fetch_optional(&mut *conn)
    .await
    .map_err(db_err)?;
    Ok(r.is_some())
}

pub(super) async fn history_page(
    conn: &mut PgConnection,
    t: Uuid,
    id: &str,
    limit: i64,
    offset: i64,
) -> Result<(Vec<Value>, i64), ApiError> {
    let rows: Vec<(Value,)> = sqlx::query_as(
        r#"SELECT jsonb_build_object(
             'id',h.id,'field',h.field::text,'oldValue',h."oldValue",
             'newValue',h."newValue",
             'effectiveFrom',to_char(h."effectiveFrom",
               'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
             'changedBy',CASE WHEN u.id IS NULL THEN NULL ELSE
               jsonb_build_object('firstName',u."firstName",
                                  'lastName',u."lastName") END) AS j
           FROM "EmploymentHistory" h
           LEFT JOIN "User" u ON u.id=h."changedById"
             AND u.tenant_id=$1::uuid
           WHERE h.tenant_id=$1::uuid AND h."employeeId"=$2
           ORDER BY h."effectiveFrom" DESC, h.id ASC
           LIMIT $3 OFFSET $4"#,
    )
    .bind(t)
    .bind(id)
    .bind(limit)
    .bind(offset)
    .fetch_all(&mut *conn)
    .await
    .map_err(db_err)?;
    let count: (i64,) = sqlx::query_as(
        r#"SELECT count(*)::bigint FROM "EmploymentHistory" h
           WHERE h.tenant_id=$1::uuid AND h."employeeId"=$2"#,
    )
    .bind(t)
    .bind(id)
    .fetch_one(&mut *conn)
    .await
    .map_err(db_err)?;
    Ok((rows.into_iter().map(|r| r.0).collect(), count.0))
}
