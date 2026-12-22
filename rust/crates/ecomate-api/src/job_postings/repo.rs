//! Job-posting SQL (Node job-postings-drizzle.repository.ts).
use super::dto::ApiError;
use ecomate_core::error::HttpError;
use serde_json::Value;
use sqlx::PgConnection;
use uuid::Uuid;

pub(super) fn db_err(e: sqlx::Error) -> ApiError {
    tracing::error!(error = %e, "job-postings query failed");
    ApiError(HttpError::internal())
}

/// Prisma row + department/designation includes. $1 = tenant in joins.
pub(super) const POSTING_JSON: &str = r#"jsonb_build_object(
 'tenantId',jp.tenant_id,'id',jp.id,'slug',jp.slug,'title',jp.title,
 'departmentId',jp."departmentId",'designationId',jp."designationId",
 'location',jp.location,'employmentType',jp."employmentType",
 'salaryMin',jp."salaryMin",'salaryMax',jp."salaryMax",
 'salaryDisplay',jp."salaryDisplay",'description',jp.description,
 'requirements',jp.requirements,'responsibilities',jp.responsibilities,
 'benefits',jp.benefits,
 'deadline',CASE WHEN jp.deadline IS NULL THEN NULL
   ELSE to_char(jp.deadline,'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') END,
 'status',jp.status,'sortOrder',jp."sortOrder",'createdById',jp."createdById",
 'createdAt',to_char(jp."createdAt",'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
 'updatedAt',to_char(jp."updatedAt",'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
 'department',CASE WHEN d.id IS NULL THEN NULL ELSE
   jsonb_build_object('id',d.id,'name',d.name,'slug',d.slug) END,
 'designation',CASE WHEN des.id IS NULL THEN NULL ELSE
   jsonb_build_object('id',des.id,'name',des.name,'slug',des.slug) END)"#;

pub(super) const JOINS: &str = r#"LEFT JOIN "Department" d
    ON d.tenant_id=$1::uuid AND d.id=jp."departmentId"
  LEFT JOIN "Designation" des
    ON des.tenant_id=$1::uuid AND des.id=jp."designationId""#;

pub(super) const ADMIN_JSON: &str = r#"(POSTING || jsonb_build_object('_count',
  jsonb_build_object('applications',
    (SELECT count(*)::int FROM "JobApplication" ja
     WHERE ja.tenant_id=$1::uuid AND ja."jobPostingId"=jp.id))))"#;

pub(super) fn admin_json() -> String {
    ADMIN_JSON.replace("POSTING", POSTING_JSON)
}

pub(super) async fn one(
    conn: &mut PgConnection,
    t: Uuid,
    id: &str,
    admin: bool,
) -> Result<Option<Value>, ApiError> {
    let expr = if admin {
        admin_json()
    } else {
        POSTING_JSON.to_string()
    };
    let sql = format!(
        r#"SELECT {expr} AS j FROM "JobPosting" jp {JOINS}
           WHERE jp.tenant_id=$1::uuid AND jp.id=$2 LIMIT 1"#
    );
    let r: Option<(Value,)> = sqlx::query_as(sqlx::AssertSqlSafe(sql.as_str()))
        .bind(t)
        .bind(id)
        .fetch_optional(&mut *conn)
        .await
        .map_err(db_err)?;
    Ok(r.map(|x| x.0))
}

pub(super) async fn assert_dept_desig(
    conn: &mut PgConnection,
    t: Uuid,
    department_id: Option<&str>,
    designation_id: Option<&str>,
) -> Result<(), ApiError> {
    if let Some(d) = department_id.filter(|v| !v.is_empty()) {
        let r: Option<(String,)> = sqlx::query_as(
            r#"SELECT d.id FROM "Department" d
               WHERE d.tenant_id=$1::uuid AND d.id=$2 LIMIT 1"#,
        )
        .bind(t)
        .bind(d)
        .fetch_optional(&mut *conn)
        .await
        .map_err(db_err)?;
        if r.is_none() {
            return Err(ApiError::not_found("Department not found"));
        }
    }
    if let Some(d) = designation_id.filter(|v| !v.is_empty()) {
        let r: Option<(String,)> = sqlx::query_as(
            r#"SELECT des.id FROM "Designation" des
               WHERE des.tenant_id=$1::uuid AND des.id=$2 LIMIT 1"#,
        )
        .bind(t)
        .bind(d)
        .fetch_optional(&mut *conn)
        .await
        .map_err(db_err)?;
        if r.is_none() {
            return Err(ApiError::not_found("Designation not found"));
        }
    }
    Ok(())
}

pub(super) fn escape_like(v: &str) -> String {
    format!(
        "%{}%",
        v.replace('\\', "\\\\")
            .replace('%', "\\%")
            .replace('_', "\\_")
    )
}
