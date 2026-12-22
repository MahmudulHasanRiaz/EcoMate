//! Thin expense-category handlers (Node expense-categories.service.ts).
//! Node also invalidates analytics cache + publishes a dashboard
//! tenant topic after writes; no cache/events handle exists in this
//! state, so that side effect is not ported (SQL result identical).
use super::dto::*;
use super::repo;
use crate::tenant_middleware::TenantContext;
use axum::Json;
use axum::extract::{Extension, Path, State};
use ecomate_core::error::HttpError;
use ecomate_db::{AccessMode, DbPool, TxOptions, with_tenant};
use serde_json::Value;
use std::sync::Arc;
use uuid::Uuid;

#[derive(Clone)]
pub struct ExpenseCategoriesState {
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
fn not_found(id: &str) -> ApiError {
    ApiError::not_found(format!("Expense category {id} not found"))
}

pub async fn find_all(
    State(s): State<ExpenseCategoriesState>,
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
    State(s): State<ExpenseCategoriesState>,
    ctx: Option<Extension<TenantContext>>,
    Path(p1): Path<String>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    let id = p1.clone();
    let row = with_tenant(&s.db, t, ro(), |conn| {
        Box::pin(async move { repo::one(conn, t, &p1).await })
    })
    .await?;
    row.map(Json).ok_or_else(|| not_found(&id))
}

pub async fn create(
    State(s): State<ExpenseCategoriesState>,
    ctx: Option<Extension<TenantContext>>,
    Json(dto): Json<ExpenseCategoryBody>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    validate(&dto, true)?;
    let row = with_tenant(&s.db, t, TxOptions::default(), |conn| {
        Box::pin(async move {
            let slug = dto.slug.clone().flatten().unwrap_or_default();
            repo::assert_slug_free(conn, t, &slug, None).await?;
            // Node asserts only for truthy accountId.
            if let Some(Some(account_id)) = &dto.account_id
                && !account_id.is_empty()
            {
                repo::assert_expense_account(conn, t, account_id).await?;
            }
            let id = Uuid::new_v4().to_string();
            // Node defaults apply only when undefined, not null:
            // expenseKind 'unclassified', isActive true, sortOrder 0.
            let expense_kind = match &dto.expense_kind {
                None => Some("unclassified".to_string()),
                Some(present) => present.clone(),
            };
            let is_active = match dto.is_active {
                None => Some(true),
                Some(present) => present,
            };
            let sort_order = match dto.sort_order {
                None => Some(0),
                Some(present) => present.map(sort_to_i32),
            };
            sqlx::query(
                r#"INSERT INTO "expense_categories" AS ec
                   (tenant_id,id,name,slug,description,icon,color,
                    "expenseKind","isActive","sortOrder","createdAt",
                    "updatedAt","accountId")
                   VALUES ($1::uuid,$2,$3,$4,$5,$6,$7,$8,$9,$10,
                           (now() AT TIME ZONE 'UTC'),
                           (now() AT TIME ZONE 'UTC'),$11)"#,
            )
            .bind(t)
            .bind(&id)
            .bind(dto.name.clone().flatten())
            .bind(&slug)
            .bind(dto.description.clone().flatten())
            .bind(dto.icon.clone().flatten())
            .bind(dto.color.clone().flatten())
            .bind(&expense_kind)
            .bind(is_active)
            .bind(sort_order)
            .bind(dto.account_id.clone().flatten())
            .execute(&mut *conn)
            .await
            .map_err(|e| repo::write_err(e, Some(&slug)))?;
            repo::one(conn, t, &id)
                .await?
                .ok_or_else(|| ApiError(HttpError::internal()))
        })
    })
    .await?;
    Ok(Json(row))
}

pub async fn update(
    State(s): State<ExpenseCategoriesState>,
    ctx: Option<Extension<TenantContext>>,
    Path(p1): Path<String>,
    Json(dto): Json<ExpenseCategoryBody>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    validate(&dto, false)?;
    if dto.is_empty() {
        return Err(ApiError::bad("No fields provided for update"));
    }
    let row = with_tenant(&s.db, t, TxOptions::default(), |conn| {
        Box::pin(async move {
            if !repo::exists(conn, t, &p1).await? {
                return Err(not_found(&p1));
            }
            if let Some(Some(slug)) = &dto.slug
                && !slug.is_empty()
            {
                repo::assert_slug_free(conn, t, slug, Some(&p1)).await?;
            }
            if let Some(Some(account_id)) = &dto.account_id
                && !account_id.is_empty()
            {
                repo::assert_expense_account(conn, t, account_id).await?;
            }
            // Present-flag CASE per WRITE_FIELDS; null binds NULL.
            let sql = r#"UPDATE "expense_categories" AS ec SET
              name=CASE WHEN $3 THEN $4 ELSE ec.name END,
              slug=CASE WHEN $5 THEN $6 ELSE ec.slug END,
              description=CASE WHEN $7 THEN $8 ELSE ec.description END,
              icon=CASE WHEN $9 THEN $10 ELSE ec.icon END,
              color=CASE WHEN $11 THEN $12 ELSE ec.color END,
              "expenseKind"=CASE WHEN $13 THEN $14 ELSE ec."expenseKind" END,
              "isActive"=CASE WHEN $15 THEN $16 ELSE ec."isActive" END,
              "sortOrder"=CASE WHEN $17 THEN $18 ELSE ec."sortOrder" END,
              "accountId"=CASE WHEN $19 THEN $20 ELSE ec."accountId" END,
              "updatedAt"=(now() AT TIME ZONE 'UTC')
              WHERE ec.tenant_id=$1::uuid AND ec.id=$2
              RETURNING ec.id"#;
            let slug_arg = dto.slug.clone().flatten();
            let r: Option<(String,)> = sqlx::query_as(sql)
                .bind(t)
                .bind(&p1)
                .bind(dto.name.is_some())
                .bind(dto.name.clone().flatten())
                .bind(dto.slug.is_some())
                .bind(&slug_arg)
                .bind(dto.description.is_some())
                .bind(dto.description.clone().flatten())
                .bind(dto.icon.is_some())
                .bind(dto.icon.clone().flatten())
                .bind(dto.color.is_some())
                .bind(dto.color.clone().flatten())
                .bind(dto.expense_kind.is_some())
                .bind(dto.expense_kind.clone().flatten())
                .bind(dto.is_active.is_some())
                .bind(dto.is_active.flatten())
                .bind(dto.sort_order.is_some())
                .bind(dto.sort_order.flatten().map(sort_to_i32))
                .bind(dto.account_id.is_some())
                .bind(dto.account_id.clone().flatten())
                .fetch_optional(&mut *conn)
                .await
                .map_err(|e| repo::write_err(e, slug_arg.as_deref()))?;
            if r.is_none() {
                return Err(not_found(&p1));
            }
            repo::one(conn, t, &p1).await?.ok_or_else(|| not_found(&p1))
        })
    })
    .await?;
    Ok(Json(row))
}

pub async fn remove(
    State(s): State<ExpenseCategoriesState>,
    ctx: Option<Extension<TenantContext>>,
    Path(p1): Path<String>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    let row = with_tenant(&s.db, t, TxOptions::default(), |conn| {
        Box::pin(async move {
            if !repo::exists(conn, t, &p1).await? {
                return Err(not_found(&p1));
            }
            let counts: (i64,) = sqlx::query_as(
                r#"SELECT count(*)::bigint FROM "Expense" e
                   WHERE e.tenant_id=$1::uuid AND e."categoryId"=$2"#,
            )
            .bind(t)
            .bind(&p1)
            .fetch_one(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            if counts.0 > 0 {
                return Err(ApiError::conflict(format!(
                    "Cannot delete: {} expense(s) use this category",
                    counts.0
                )));
            }
            // Node remove returns the bare row (no _count/account).
            let sql = format!(
                r#"DELETE FROM "expense_categories" AS ec
                   WHERE ec.tenant_id=$1::uuid AND ec.id=$2
                   RETURNING {} AS j"#,
                repo::ec_json()
            );
            let r: Option<(Value,)> = sqlx::query_as(sqlx::AssertSqlSafe(sql.as_str()))
                .bind(t)
                .bind(&p1)
                .fetch_optional(&mut *conn)
                .await
                .map_err(|e| repo::write_err(e, None))?;
            r.map(|x| x.0).ok_or_else(|| not_found(&p1))
        })
    })
    .await?;
    Ok(Json(row))
}
