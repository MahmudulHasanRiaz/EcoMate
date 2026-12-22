//! Thin job-posting handlers (Node job-postings.service.ts).
//! Apply (multipart CV upload + applications service) honest 501.
use super::dto::*;
use super::repo;
use crate::guard::AuthUser;
use crate::tenant_middleware::TenantContext;
use axum::Json;
use axum::extract::{Extension, Path, Query, State};
use ecomate_core::error::HttpError;
use ecomate_db::{AccessMode, DbPool, TxOptions, with_tenant};
use serde_json::{Value, json};
use std::sync::Arc;
use uuid::Uuid;

#[derive(Clone)]
pub struct JobPostingsState {
    pub db: Arc<DbPool>,
}

fn tenant(ctx: &Option<Extension<TenantContext>>) -> Result<Uuid, ApiError> {
    ctx.as_ref()
        .and_then(|Extension(c)| c.tenant_id.parse().ok())
        .ok_or_else(|| ApiError(HttpError::forbidden("Tenant context required")))
}
fn ro() -> TxOptions {
    TxOptions {
        access_mode: AccessMode::ReadOnly,
        ..Default::default()
    }
}
/// Node assertCareersFeature: parent admin_hr AND admin_hr_careers.
/// Guard meta already enforces careers key; parent checked here from
/// registry features when present.
fn assert_careers(ctx: &Option<Extension<TenantContext>>) -> Result<(), ApiError> {
    if let Some(Extension(c)) = ctx
        && let Some(features) = &c.record.features
    {
        let has = |k: &str| features.iter().any(|f| f == k || f == "*");
        if !has("admin_hr") {
            return Err(ApiError(HttpError::forbidden(
                "Feature \"admin_hr\" is not included in your plan",
            )));
        }
        if !has("admin_hr_careers") {
            return Err(ApiError(HttpError::forbidden(
                "Feature \"admin_hr_careers\" is not included in your plan",
            )));
        }
    }
    Ok(())
}
fn meta(total: i64, page: i64, per: i64) -> Value {
    json!({"total": total, "page": page, "perPage": per,
           "totalPages": (total + per - 1) / per})
}

pub async fn list_public(
    State(s): State<JobPostingsState>,
    ctx: Option<Extension<TenantContext>>,
    Query(q): Query<PublicQuery>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    let page = to_page(&q.page);
    let per = to_per_page(&q.per_page);
    let out = with_tenant(&s.db, t, ro(), |conn| {
        Box::pin(async move {
            // Department filter resolves id-or-slug first (Node).
            let mut dept_id: Option<String> = None;
            if let Some(dept) = q.department.as_deref().filter(|d| !d.is_empty()) {
                let r: Option<(String,)> = sqlx::query_as(
                    r#"SELECT d.id FROM "Department" d
                       WHERE d.tenant_id=$1::uuid AND (d.id=$2 OR d.slug=$2) LIMIT 1"#,
                )
                .bind(t)
                .bind(dept)
                .fetch_optional(&mut *conn)
                .await
                .map_err(repo::db_err)?;
                match r {
                    Some((id,)) => dept_id = Some(id),
                    None => {
                        return Ok::<_, ApiError>(json!({
                            "data": [], "meta": meta(0, page, per)
                        }));
                    }
                }
            }
            let where_sql = r#"jp.tenant_id=$1::uuid AND jp.status='PUBLISHED'
                AND (jp.deadline IS NULL OR jp.deadline > (now() AT TIME ZONE 'UTC'))
                AND ($2::text IS NULL OR jp."employmentType"=$2)
                AND ($3::text IS NULL OR jp.location ILIKE $3 ESCAPE '\')
                AND ($4::text IS NULL OR jp."departmentId"=$4)"#;
            let location = q
                .location
                .as_deref()
                .filter(|l| !l.is_empty())
                .map(repo::escape_like);
            let sql = format!(
                r#"SELECT {} AS j FROM "JobPosting" jp {}
                   WHERE {where_sql}
                   ORDER BY jp."sortOrder" ASC, jp."createdAt" DESC, jp.id DESC
                   LIMIT $5 OFFSET $6"#,
                repo::POSTING_JSON,
                repo::JOINS
            );
            let rows: Vec<(Value,)> = sqlx::query_as(sqlx::AssertSqlSafe(sql.as_str()))
                .bind(t)
                .bind(q.employment_type.as_deref().filter(|v| !v.is_empty()))
                .bind(&location)
                .bind(&dept_id)
                .bind(per)
                .bind((page - 1) * per)
                .fetch_all(&mut *conn)
                .await
                .map_err(repo::db_err)?;
            let count_sql =
                format!(r#"SELECT count(*)::text FROM "JobPosting" jp WHERE {where_sql}"#);
            let (total,): (String,) = sqlx::query_as(sqlx::AssertSqlSafe(count_sql.as_str()))
                .bind(t)
                .bind(q.employment_type.as_deref().filter(|v| !v.is_empty()))
                .bind(&location)
                .bind(&dept_id)
                .fetch_one(&mut *conn)
                .await
                .map_err(repo::db_err)?;
            Ok::<_, ApiError>(json!({
                "data": rows.into_iter().map(|x| x.0).collect::<Vec<_>>(),
                "meta": meta(total.parse().unwrap_or(0), page, per),
            }))
        })
    })
    .await?;
    Ok(Json(out))
}

pub async fn find_public(
    State(s): State<JobPostingsState>,
    ctx: Option<Extension<TenantContext>>,
    Path(p1): Path<String>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    let row = with_tenant(&s.db, t, ro(), |conn| {
        Box::pin(async move {
            let sql = format!(
                r#"SELECT {} AS j FROM "JobPosting" jp {}
                   WHERE jp.tenant_id=$1::uuid AND jp.slug=$2 LIMIT 1"#,
                repo::POSTING_JSON,
                repo::JOINS
            );
            let r: Option<(Value,)> = sqlx::query_as(sqlx::AssertSqlSafe(sql.as_str()))
                .bind(t)
                .bind(&p1)
                .fetch_optional(&mut *conn)
                .await
                .map_err(repo::db_err)?;
            Ok::<_, ApiError>(r.map(|x| x.0))
        })
    })
    .await?;
    let row = row.ok_or_else(|| ApiError::not_found("Job posting not found"))?;
    if row["status"] != json!("PUBLISHED") {
        return Err(ApiError::not_found("Job posting not found"));
    }
    if let Some(deadline) = row["deadline"].as_str() {
        let now = time::OffsetDateTime::now_utc()
            .format(&time::format_description::well_known::Rfc3339)
            .unwrap_or_default();
        if deadline <= now.as_str() {
            return Err(ApiError::not_found("Job posting not found"));
        }
    }
    Ok(Json(row))
}

pub async fn list_admin(
    State(s): State<JobPostingsState>,
    ctx: Option<Extension<TenantContext>>,
    Query(q): Query<AdminQuery>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    assert_careers(&ctx)?;
    let page = to_page(&q.page);
    let per = to_per_page(&q.per_page);
    let out = with_tenant(&s.db, t, ro(), |conn| {
        Box::pin(async move {
            let sql = format!(
                r#"SELECT {} AS j FROM "JobPosting" jp {}
                   WHERE jp.tenant_id=$1::uuid
                     AND ($2::text IS NULL OR jp.status=$2)
                   ORDER BY jp."sortOrder" ASC, jp."createdAt" DESC, jp.id DESC
                   LIMIT $3 OFFSET $4"#,
                repo::admin_json(),
                repo::JOINS
            );
            let rows: Vec<(Value,)> = sqlx::query_as(sqlx::AssertSqlSafe(sql.as_str()))
                .bind(t)
                .bind(q.status.as_deref().filter(|v| !v.is_empty()))
                .bind(per)
                .bind((page - 1) * per)
                .fetch_all(&mut *conn)
                .await
                .map_err(repo::db_err)?;
            let (total,): (String,) = sqlx::query_as(
                r#"SELECT count(*)::text FROM "JobPosting" jp
                   WHERE jp.tenant_id=$1::uuid
                     AND ($2::text IS NULL OR jp.status=$2)"#,
            )
            .bind(t)
            .bind(q.status.as_deref().filter(|v| !v.is_empty()))
            .fetch_one(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            Ok::<_, ApiError>(json!({
                "data": rows.into_iter().map(|x| x.0).collect::<Vec<_>>(),
                "meta": meta(total.parse().unwrap_or(0), page, per),
            }))
        })
    })
    .await?;
    Ok(Json(out))
}

pub async fn find_admin(
    State(s): State<JobPostingsState>,
    ctx: Option<Extension<TenantContext>>,
    Path(p1): Path<String>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    assert_careers(&ctx)?;
    let row = with_tenant(&s.db, t, ro(), |conn| {
        Box::pin(async move { repo::one(conn, t, &p1, true).await })
    })
    .await?;
    row.map(Json)
        .ok_or_else(|| ApiError::not_found("Job posting not found"))
}

pub async fn create(
    State(s): State<JobPostingsState>,
    ctx: Option<Extension<TenantContext>>,
    user: Option<Extension<AuthUser>>,
    Json(dto): Json<PostingBody>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    assert_careers(&ctx)?;
    validate(&dto, true)?;
    if let (Some(min), Some(max)) = (dto.salary_min, dto.salary_max)
        && max < min
    {
        return Err(ApiError::bad("salaryMax must not be less than salaryMin"));
    }
    let base_slug = slugify(dto.title.as_deref().unwrap_or(""));
    let created_by = user.map(|Extension(u)| u.user_id);
    let row = with_tenant(&s.db, t, TxOptions::default(), |conn| {
        Box::pin(async move {
            repo::assert_dept_desig(
                conn,
                t,
                dto.department_id.as_deref(),
                dto.designation_id.as_deref(),
            )
            .await?;
            let mut slug = base_slug.clone();
            let mut n = 2;
            loop {
                let taken: Option<(String,)> = sqlx::query_as(
                    r#"SELECT jp.id FROM "JobPosting" jp
                       WHERE jp.tenant_id=$1::uuid AND jp.slug=$2 LIMIT 1"#,
                )
                .bind(t)
                .bind(&slug)
                .fetch_optional(&mut *conn)
                .await
                .map_err(repo::db_err)?;
                if taken.is_none() {
                    break;
                }
                slug = format!("{base_slug}-{n}");
                n += 1;
            }
            let id = Uuid::new_v4().to_string();
            sqlx::query(
                r#"INSERT INTO "JobPosting" AS jp
                   (tenant_id,id,slug,title,"departmentId","designationId",location,
                    "employmentType","salaryMin","salaryMax","salaryDisplay",
                    description,requirements,responsibilities,benefits,deadline,
                    status,"sortOrder","createdById","createdAt","updatedAt")
                   VALUES ($1::uuid,$2,$3,$4,$5,$6,$7,COALESCE($8,'Full-time'),
                           $9,$10,$11,$12,$13,$14,$15::jsonb,
                           CASE WHEN $16::text IS NULL THEN NULL
                                ELSE ($16::timestamptz AT TIME ZONE 'UTC') END,
                           COALESCE($17,'DRAFT'),COALESCE($18,0),$19,
                           (now() AT TIME ZONE 'UTC'),(now() AT TIME ZONE 'UTC'))"#,
            )
            .bind(t)
            .bind(&id)
            .bind(&slug)
            .bind(&dto.title)
            .bind(&dto.department_id)
            .bind(&dto.designation_id)
            .bind(&dto.location)
            .bind(&dto.employment_type)
            .bind(dto.salary_min)
            .bind(dto.salary_max)
            .bind(&dto.salary_display)
            .bind(&dto.description)
            .bind(&dto.requirements)
            .bind(&dto.responsibilities)
            .bind(
                dto.benefits
                    .as_ref()
                    .map(|b| Value::Array(b.iter().cloned().map(Value::String).collect())),
            )
            .bind(dto.deadline.as_deref().filter(|d| !d.is_empty()))
            .bind(&dto.status)
            .bind(dto.sort_order)
            .bind(&created_by)
            .execute(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            repo::one(conn, t, &id, false)
                .await?
                .ok_or_else(|| ApiError::not_found("Job posting not found"))
        })
    })
    .await?;
    Ok(Json(row))
}

pub async fn update(
    State(s): State<JobPostingsState>,
    ctx: Option<Extension<TenantContext>>,
    Path(p1): Path<String>,
    Json(dto): Json<PostingBody>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    assert_careers(&ctx)?;
    validate(&dto, false)?;
    let row = with_tenant(&s.db, t, TxOptions::default(), |conn| {
        Box::pin(async move {
            let cur: Option<(Option<i64>, Option<i64>)> = sqlx::query_as(
                r#"SELECT jp."salaryMin", jp."salaryMax" FROM "JobPosting" jp
                   WHERE jp.tenant_id=$1::uuid AND jp.id=$2 LIMIT 1"#,
            )
            .bind(t)
            .bind(&p1)
            .fetch_optional(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            let (cur_min, cur_max) =
                cur.ok_or_else(|| ApiError::not_found("Job posting not found"))?;
            repo::assert_dept_desig(
                conn,
                t,
                dto.department_id.as_deref(),
                dto.designation_id.as_deref(),
            )
            .await?;
            let min = dto.salary_min.or(cur_min);
            let max = dto.salary_max.or(cur_max);
            if let (Some(min), Some(max)) = (min, max)
                && max < min
            {
                return Err(ApiError::bad("salaryMax must not be less than salaryMin"));
            }
            sqlx::query(
                r#"UPDATE "JobPosting" AS jp SET
                  title=CASE WHEN $3 THEN $4 ELSE jp.title END,
                  "departmentId"=CASE WHEN $5 THEN $6 ELSE jp."departmentId" END,
                  "designationId"=CASE WHEN $7 THEN $8 ELSE jp."designationId" END,
                  location=CASE WHEN $9 THEN $10 ELSE jp.location END,
                  "employmentType"=CASE WHEN $11 THEN $12 ELSE jp."employmentType" END,
                  "salaryMin"=CASE WHEN $13 THEN $14 ELSE jp."salaryMin" END,
                  "salaryMax"=CASE WHEN $15 THEN $16 ELSE jp."salaryMax" END,
                  "salaryDisplay"=CASE WHEN $17 THEN $18 ELSE jp."salaryDisplay" END,
                  description=CASE WHEN $19 THEN $20 ELSE jp.description END,
                  requirements=CASE WHEN $21 THEN $22 ELSE jp.requirements END,
                  responsibilities=CASE WHEN $23 THEN $24 ELSE jp.responsibilities END,
                  benefits=CASE WHEN $25 THEN $26::jsonb ELSE jp.benefits END,
                  deadline=CASE WHEN $27 THEN
                    CASE WHEN $28::text IS NULL THEN NULL
                         ELSE ($28::timestamptz AT TIME ZONE 'UTC') END
                    ELSE jp.deadline END,
                  status=CASE WHEN $29 THEN $30 ELSE jp.status END,
                  "sortOrder"=CASE WHEN $31 THEN $32 ELSE jp."sortOrder" END,
                  "updatedAt"=(now() AT TIME ZONE 'UTC')
                  WHERE jp.tenant_id=$1::uuid AND jp.id=$2"#,
            )
            .bind(t)
            .bind(&p1)
            .bind(dto.title.is_some())
            .bind(&dto.title)
            .bind(dto.department_id.is_some())
            .bind(&dto.department_id)
            .bind(dto.designation_id.is_some())
            .bind(&dto.designation_id)
            .bind(dto.location.is_some())
            .bind(&dto.location)
            .bind(dto.employment_type.is_some())
            .bind(&dto.employment_type)
            .bind(dto.salary_min.is_some())
            .bind(dto.salary_min)
            .bind(dto.salary_max.is_some())
            .bind(dto.salary_max)
            .bind(dto.salary_display.is_some())
            .bind(&dto.salary_display)
            .bind(dto.description.is_some())
            .bind(&dto.description)
            .bind(dto.requirements.is_some())
            .bind(&dto.requirements)
            .bind(dto.responsibilities.is_some())
            .bind(&dto.responsibilities)
            .bind(dto.benefits.is_some())
            .bind(
                dto.benefits
                    .as_ref()
                    .map(|b| Value::Array(b.iter().cloned().map(Value::String).collect())),
            )
            .bind(dto.deadline.is_some())
            .bind(dto.deadline.as_deref().filter(|d| !d.is_empty()))
            .bind(dto.status.is_some())
            .bind(&dto.status)
            .bind(dto.sort_order.is_some())
            .bind(dto.sort_order)
            .execute(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            repo::one(conn, t, &p1, false)
                .await?
                .ok_or_else(|| ApiError::not_found("Job posting not found"))
        })
    })
    .await?;
    Ok(Json(row))
}

pub async fn apply() -> HandlerResult {
    Err(ApiError::not_implemented(
        "not yet ported (wave 11 job-postings: multipart CV apply + applications service)",
    ))
}
