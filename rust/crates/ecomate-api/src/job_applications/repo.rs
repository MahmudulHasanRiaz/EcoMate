//! Job-application SQL (Node job-applications-drizzle
//! .repository.ts admin legs).
use super::dto::ApiError;
use ecomate_core::error::HttpError;
use serde_json::Value;
use sqlx::PgConnection;
use uuid::Uuid;

pub(super) fn db_err(e: sqlx::Error) -> ApiError {
    tracing::error!(error = %e, "job-applications query failed");
    ApiError(HttpError::internal())
}

/// Full application row, Prisma scalar order.
pub(super) const APP_JSON: &str = concat!(
    "jsonb_build_object('tenantId',a.tenant_id,'id',a.id,",
    "'jobPostingId',a.\"jobPostingId\",'fullName',a.\"fullName\",",
    "'email',a.email,'phone',a.phone,'coverLetter',a.\"coverLetter\",",
    "'cvUrl',a.\"cvUrl\",'cvOriginalName',a.\"cvOriginalName\",",
    "'cvDeletedAt',CASE WHEN a.\"cvDeletedAt\" IS NULL THEN NULL ELSE ",
    "to_char(a.\"cvDeletedAt\",'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') END,",
    "'cvDeletedById',a.\"cvDeletedById\",'portfolioUrl',a.\"portfolioUrl\",",
    "'status',a.status,'internalNote',a.\"internalNote\",",
    "'reviewedById',a.\"reviewedById\",",
    "'reviewedAt',CASE WHEN a.\"reviewedAt\" IS NULL THEN NULL ELSE ",
    "to_char(a.\"reviewedAt\",'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') END,",
    "'createdAt',to_char(a.\"createdAt\",'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"'),",
    "'updatedAt',to_char(a.\"updatedAt\",'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"'))"
);
const POSTING_LIST: &str = concat!(
    "CASE WHEN p.id IS NULL THEN NULL ELSE ",
    "jsonb_build_object('id',p.id,'title',p.title,'slug',p.slug) END"
);
const POSTING_DETAIL: &str = concat!(
    "CASE WHEN p.id IS NULL THEN NULL ELSE ",
    "jsonb_build_object('id',p.id,'title',p.title,'slug',p.slug,",
    "'location',p.location,'employmentType',p.\"employmentType\") END"
);

pub(super) async fn list_admin(
    conn: &mut PgConnection,
    t: Uuid,
    job_id: Option<&str>,
    status: Option<&str>,
    page: i64,
    per_page: i64,
) -> Result<(Vec<Value>, i64), ApiError> {
    let job_id = job_id.filter(|v| !v.is_empty());
    let status = status.filter(|v| !v.is_empty());
    let where_sql = "a.tenant_id=$1::uuid \
        AND ($2::text IS NULL OR a.\"jobPostingId\"=$2) \
        AND ($3::text IS NULL OR a.status=$3)";
    let total: Option<(String,)> = sqlx::query_as(sqlx::AssertSqlSafe(
        format!("SELECT count(*)::text FROM \"JobApplication\" a WHERE {where_sql}").as_str(),
    ))
    .bind(t)
    .bind(job_id)
    .bind(status)
    .fetch_optional(&mut *conn)
    .await
    .map_err(db_err)?;
    let total = total.and_then(|x| x.0.parse().ok()).unwrap_or(0);
    let sql = format!(
        "SELECT ({APP_JSON}) || jsonb_build_object('jobPosting',{POSTING_LIST}) AS j \
         FROM \"JobApplication\" a \
         LEFT JOIN \"JobPosting\" p ON p.id=a.\"jobPostingId\" AND p.tenant_id=$1::uuid \
         WHERE {where_sql} \
         ORDER BY a.\"createdAt\" DESC, a.id ASC LIMIT $4 OFFSET $5"
    );
    let r: Vec<(Value,)> = sqlx::query_as(sqlx::AssertSqlSafe(sql.as_str()))
        .bind(t)
        .bind(job_id)
        .bind(status)
        .bind(per_page)
        .bind((page - 1) * per_page)
        .fetch_all(&mut *conn)
        .await
        .map_err(db_err)?;
    Ok((r.into_iter().map(|x| x.0).collect(), total))
}

pub(super) async fn find_admin(
    conn: &mut PgConnection,
    t: Uuid,
    id: &str,
) -> Result<Option<Value>, ApiError> {
    let sql = format!(
        "SELECT ({APP_JSON}) || jsonb_build_object('jobPosting',{POSTING_DETAIL}) AS j \
         FROM \"JobApplication\" a \
         LEFT JOIN \"JobPosting\" p ON p.id=a.\"jobPostingId\" AND p.tenant_id=$1::uuid \
         WHERE a.tenant_id=$1::uuid AND a.id=$2 LIMIT 1"
    );
    let r: Option<(Value,)> = sqlx::query_as(sqlx::AssertSqlSafe(sql.as_str()))
        .bind(t)
        .bind(id)
        .fetch_optional(&mut *conn)
        .await
        .map_err(db_err)?;
    Ok(r.map(|x| x.0))
}

/// List-shape row by id (update/clear return shape, same tx use).
pub(super) async fn list_shape(
    conn: &mut PgConnection,
    t: Uuid,
    id: &str,
) -> Result<Option<Value>, ApiError> {
    let sql = format!(
        "SELECT ({APP_JSON}) || jsonb_build_object('jobPosting',{POSTING_LIST}) AS j \
         FROM \"JobApplication\" a \
         LEFT JOIN \"JobPosting\" p ON p.id=a.\"jobPostingId\" AND p.tenant_id=$1::uuid \
         WHERE a.tenant_id=$1::uuid AND a.id=$2 LIMIT 1"
    );
    let r: Option<(Value,)> = sqlx::query_as(sqlx::AssertSqlSafe(sql.as_str()))
        .bind(t)
        .bind(id)
        .fetch_optional(&mut *conn)
        .await
        .map_err(db_err)?;
    Ok(r.map(|x| x.0))
}

/// downloadCv metadata / deleteCv state: cv fields only.
pub(super) async fn cv_meta(
    conn: &mut PgConnection,
    t: Uuid,
    id: &str,
) -> Result<Option<(Option<String>, Option<String>)>, ApiError> {
    let r: Option<(Option<String>, Option<String>)> = sqlx::query_as(
        "SELECT \"cvUrl\",\"cvOriginalName\" FROM \"JobApplication\" \
         WHERE tenant_id=$1::uuid AND id=$2 LIMIT 1",
    )
    .bind(t)
    .bind(id)
    .fetch_optional(&mut *conn)
    .await
    .map_err(db_err)?;
    Ok(r)
}
