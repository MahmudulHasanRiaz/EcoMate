//! Thin designation handlers (Node designations.service.ts).
use super::dto::*;
use super::repo;
use crate::tenant_middleware::TenantContext;
use axum::Json;
use axum::extract::{Extension, Path, State};
use ecomate_core::error::HttpError;
use ecomate_db::{AccessMode, DbPool, TxOptions, with_tenant};
use serde_json::{Value, json};
use std::sync::Arc;
use uuid::Uuid;

#[derive(Clone)]
pub struct DesignationsState {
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

pub async fn find_all(
    State(s): State<DesignationsState>,
    ctx: Option<Extension<TenantContext>>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    let rows = with_tenant(&s.db, t, ro(), |conn| {
        Box::pin(async move { repo::list(conn, t).await })
    })
    .await?;
    Ok(Json(Value::Array(rows)))
}

pub async fn find_one(
    State(s): State<DesignationsState>,
    ctx: Option<Extension<TenantContext>>,
    Path(p1): Path<String>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    let row = with_tenant(&s.db, t, ro(), |conn| {
        Box::pin(async move { repo::one(conn, t, &p1).await })
    })
    .await?;
    row.map(Json)
        .ok_or_else(|| ApiError::not_found("Designation not found"))
}

pub async fn create(
    State(s): State<DesignationsState>,
    ctx: Option<Extension<TenantContext>>,
    Json(dto): Json<DesignationBody>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    validate(&dto, true)?;
    let name = dto.name.clone().flatten().unwrap_or_default();
    let slug = slugify(&name);
    // Node: level ?? 0 (explicit null also defaults on create).
    let level = dto.level.flatten().map(level_to_i32).unwrap_or(0);
    let row = with_tenant(&s.db, t, TxOptions::default(), |conn| {
        Box::pin(async move {
            if repo::id_by_name(conn, t, &name).await?.is_some() {
                return Err(ApiError::conflict("Designation name already exists"));
            }
            let sql = format!(
                r#"INSERT INTO "Designation" AS d
                   (tenant_id,id,name,slug,level,"isActive",
                    "createdAt","updatedAt")
                   VALUES ($1::uuid,$2,$3,$4,$5,true,
                           (now() AT TIME ZONE 'UTC'),
                           (now() AT TIME ZONE 'UTC'))
                   RETURNING {} AS j"#,
                repo::DESIG_JSON
            );
            let r: (Value,) = sqlx::query_as(sqlx::AssertSqlSafe(sql.as_str()))
                .bind(t)
                .bind(Uuid::new_v4().to_string())
                .bind(&name)
                .bind(&slug)
                .bind(level)
                .fetch_one(&mut *conn)
                .await
                .map_err(|e| repo::unique_or_db_err(e, "Designation name already exists"))?;
            Ok::<_, ApiError>(r.0)
        })
    })
    .await?;
    Ok(Json(row))
}

pub async fn update(
    State(s): State<DesignationsState>,
    ctx: Option<Extension<TenantContext>>,
    Path(p1): Path<String>,
    Json(dto): Json<DesignationBody>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    validate(&dto, false)?;
    let slug = match &dto.name {
        Some(Some(n)) if !n.is_empty() => Some(slugify(n)),
        _ => None,
    };
    let row = with_tenant(&s.db, t, TxOptions::default(), |conn| {
        Box::pin(async move {
            if !repo::exists(conn, t, &p1).await? {
                return Err(ApiError::not_found("Designation not found"));
            }
            if let Some(Some(n)) = &dto.name
                && !n.is_empty()
                && let Some(other) = repo::id_by_name(conn, t, n).await?
                && other != p1
            {
                return Err(ApiError::conflict("Designation name already exists"));
            }
            // Present-flag CASE: absent keeps, explicit null binds NULL
            // (Node spreads dto verbatim into the update input).
            let sql = format!(
                r#"UPDATE "Designation" AS d SET
                  name=CASE WHEN $3 THEN $4 ELSE d.name END,
                  slug=CASE WHEN $5 THEN $6 ELSE d.slug END,
                  level=CASE WHEN $7 THEN $8 ELSE d.level END,
                  "isActive"=CASE WHEN $9 THEN $10 ELSE d."isActive" END,
                  "updatedAt"=(now() AT TIME ZONE 'UTC')
                  WHERE d.tenant_id=$1::uuid AND d.id=$2
                  RETURNING {} AS j"#,
                repo::DESIG_JSON
            );
            let r: Option<(Value,)> = sqlx::query_as(sqlx::AssertSqlSafe(sql.as_str()))
                .bind(t)
                .bind(&p1)
                .bind(dto.name.is_some())
                .bind(dto.name.clone().flatten())
                .bind(slug.is_some())
                .bind(&slug)
                .bind(dto.level.is_some())
                .bind(dto.level.flatten().map(level_to_i32))
                .bind(dto.is_active.is_some())
                .bind(dto.is_active.flatten())
                .fetch_optional(&mut *conn)
                .await
                .map_err(|e| repo::unique_or_db_err(e, "Designation name already exists"))?;
            r.map(|x| x.0)
                .ok_or_else(|| ApiError::not_found("Designation not found"))
        })
    })
    .await?;
    Ok(Json(row))
}

pub async fn remove(
    State(s): State<DesignationsState>,
    ctx: Option<Extension<TenantContext>>,
    Path(p1): Path<String>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    with_tenant(&s.db, t, TxOptions::default(), |conn| {
        Box::pin(async move {
            if !repo::exists(conn, t, &p1).await? {
                return Err(ApiError::not_found("Designation not found"));
            }
            let counts: (i64,) = sqlx::query_as(
                r#"SELECT count(*)::bigint FROM "Employee" e
                   WHERE e.tenant_id=$1::uuid AND e."designationId"=$2"#,
            )
            .bind(t)
            .bind(&p1)
            .fetch_one(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            if counts.0 > 0 {
                return Err(ApiError::conflict(
                    "Cannot delete designation assigned to employees",
                ));
            }
            let r: Option<(String,)> = sqlx::query_as(
                r#"DELETE FROM "Designation" AS d
                   WHERE d.tenant_id=$1::uuid AND d.id=$2 RETURNING d.id"#,
            )
            .bind(t)
            .bind(&p1)
            .fetch_optional(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            if r.is_none() {
                return Err(ApiError::not_found("Designation not found"));
            }
            Ok::<_, ApiError>(())
        })
    })
    .await?;
    Ok(Json(json!({"message": "Deleted"})))
}
