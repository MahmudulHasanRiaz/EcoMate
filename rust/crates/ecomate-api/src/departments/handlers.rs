//! Thin department handlers (Node departments.service.ts).
use super::dto::*;
use super::repo;
use crate::tenant_middleware::TenantContext;
use axum::Json;
use axum::extract::{Extension, Path, Query, State};
use ecomate_core::error::HttpError;
use ecomate_db::{AccessMode, DbPool, TxOptions, with_tenant};
use serde::Deserialize;
use serde_json::{Value, json};
use std::sync::Arc;
use uuid::Uuid;

#[derive(Clone)]
pub struct DepartmentsState {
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

#[derive(Debug, Default, Deserialize)]
pub struct ListQuery {
    pub page: Option<String>,
    #[serde(rename = "perPage")]
    pub per_page: Option<String>,
    #[serde(rename = "isActive")]
    pub is_active: Option<String>,
}

pub async fn find_all(
    State(s): State<DepartmentsState>,
    ctx: Option<Extension<TenantContext>>,
    Query(q): Query<ListQuery>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    // Node: page parseInt default 1 (NaN -> offset NaN -> DB error;
    // 0 sentinel reproduces the failing negative offset).
    let page = parse_int_js(q.page.as_deref(), 1).unwrap_or(0);
    let per_page = clamp_per_page(parse_int_js(q.per_page.as_deref(), 20));
    let is_active = q.is_active.as_deref().map(|v| v == "true");
    let (data, total) = with_tenant(&s.db, t, ro(), |conn| {
        Box::pin(async move { repo::list(conn, t, page, per_page, is_active).await })
    })
    .await?;
    let total_pages = (total as f64 / per_page as f64).ceil() as i64;
    Ok(Json(json!({
        "data": data,
        "meta": {"total": total, "page": page, "perPage": per_page,
                 "totalPages": total_pages}
    })))
}

pub async fn find_one(
    State(s): State<DepartmentsState>,
    ctx: Option<Extension<TenantContext>>,
    Path(p1): Path<String>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    let row = with_tenant(&s.db, t, ro(), |conn| {
        Box::pin(async move { repo::one(conn, t, &p1).await })
    })
    .await?;
    row.map(Json)
        .ok_or_else(|| ApiError::not_found("Department not found"))
}

pub async fn create(
    State(s): State<DepartmentsState>,
    ctx: Option<Extension<TenantContext>>,
    Json(dto): Json<DepartmentBody>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    validate(&dto, true)?;
    let name = dto.name.clone().flatten().unwrap_or_default();
    let slug = slugify(&name);
    // Node: description undefined/null -> NULL; isActive ?? true.
    let description = dto.description.clone().flatten();
    let is_active = dto.is_active.flatten().unwrap_or(true);
    let row = with_tenant(&s.db, t, TxOptions::default(), |conn| {
        Box::pin(async move {
            if repo::id_by_name(conn, t, &name).await?.is_some() {
                return Err(ApiError::conflict("Department name already exists"));
            }
            let sql = format!(
                r#"INSERT INTO "Department" AS d
                   (tenant_id,id,name,slug,description,"isActive",
                    "createdAt","updatedAt")
                   VALUES ($1::uuid,$2,$3,$4,$5,$6,
                           (now() AT TIME ZONE 'UTC'),
                           (now() AT TIME ZONE 'UTC'))
                   RETURNING {} AS j"#,
                repo::DEPT_JSON
            );
            let r: (Value,) = sqlx::query_as(sqlx::AssertSqlSafe(sql.as_str()))
                .bind(t)
                .bind(Uuid::new_v4().to_string())
                .bind(&name)
                .bind(&slug)
                .bind(&description)
                .bind(is_active)
                .fetch_one(&mut *conn)
                .await
                .map_err(|e| repo::unique_or_db_err(e, "Department name already exists"))?;
            Ok::<_, ApiError>(r.0)
        })
    })
    .await?;
    Ok(Json(row))
}

pub async fn update(
    State(s): State<DepartmentsState>,
    ctx: Option<Extension<TenantContext>>,
    Path(p1): Path<String>,
    Json(dto): Json<DepartmentBody>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    validate(&dto, false)?;
    // Slug derived only when name truthy (Node service).
    let slug = match &dto.name {
        Some(Some(n)) if !n.is_empty() => Some(slugify(n)),
        _ => None,
    };
    let row = with_tenant(&s.db, t, TxOptions::default(), |conn| {
        Box::pin(async move {
            if !repo::exists(conn, t, &p1).await? {
                return Err(ApiError::not_found("Department not found"));
            }
            if let Some(Some(n)) = &dto.name
                && !n.is_empty()
                && let Some(other) = repo::id_by_name(conn, t, n).await?
                && other != p1
            {
                return Err(ApiError::conflict("Department name already exists"));
            }
            // Present-flag CASE: absent keeps, explicit null binds NULL.
            let sql = format!(
                r#"UPDATE "Department" AS d SET
                  name=CASE WHEN $3 THEN $4 ELSE d.name END,
                  slug=CASE WHEN $5 THEN $6 ELSE d.slug END,
                  description=CASE WHEN $7 THEN $8 ELSE d.description END,
                  "isActive"=CASE WHEN $9 THEN $10 ELSE d."isActive" END,
                  "updatedAt"=(now() AT TIME ZONE 'UTC')
                  WHERE d.tenant_id=$1::uuid AND d.id=$2
                  RETURNING {} AS j"#,
                repo::DEPT_JSON
            );
            let r: Option<(Value,)> = sqlx::query_as(sqlx::AssertSqlSafe(sql.as_str()))
                .bind(t)
                .bind(&p1)
                .bind(dto.name.is_some())
                .bind(dto.name.clone().flatten())
                .bind(slug.is_some())
                .bind(&slug)
                .bind(dto.description.is_some())
                .bind(dto.description.clone().flatten())
                .bind(dto.is_active.is_some())
                .bind(dto.is_active.flatten())
                .fetch_optional(&mut *conn)
                .await
                .map_err(|e| repo::unique_or_db_err(e, "Department name already exists"))?;
            r.map(|x| x.0)
                .ok_or_else(|| ApiError::not_found("Department not found"))
        })
    })
    .await?;
    Ok(Json(row))
}

pub async fn remove(
    State(s): State<DepartmentsState>,
    ctx: Option<Extension<TenantContext>>,
    Path(p1): Path<String>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    with_tenant(&s.db, t, TxOptions::default(), |conn| {
        Box::pin(async move {
            if !repo::exists(conn, t, &p1).await? {
                return Err(ApiError::not_found("Department not found"));
            }
            let counts: (i64,) = sqlx::query_as(
                r#"SELECT count(*)::bigint FROM "Employee" e
                   WHERE e.tenant_id=$1::uuid AND e."departmentId"=$2"#,
            )
            .bind(t)
            .bind(&p1)
            .fetch_one(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            if counts.0 > 0 {
                return Err(ApiError::conflict("Department is assigned to employees"));
            }
            // FK violation (e.g. JobPosting) -> Node P2003 raw -> 500.
            let r: Option<(String,)> = sqlx::query_as(
                r#"DELETE FROM "Department" AS d
                   WHERE d.tenant_id=$1::uuid AND d.id=$2 RETURNING d.id"#,
            )
            .bind(t)
            .bind(&p1)
            .fetch_optional(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            if r.is_none() {
                return Err(ApiError::not_found("Department not found"));
            }
            Ok::<_, ApiError>(())
        })
    })
    .await?;
    Ok(Json(json!({"message": "Deleted"})))
}
