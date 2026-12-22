//! Thin review handlers (Node reviews.service.ts). Bridge notify
//! on approve/remove is an external side effect, not ported.
use super::dto::*;
use super::repo;
use crate::tenant_middleware::TenantContext;
use axum::Json;
use axum::extract::{Extension, Path, Query, State};
use ecomate_core::error::HttpError;
use ecomate_db::{AccessMode, DbPool, TxOptions, with_tenant};
use serde_json::{Value, json};
use std::sync::Arc;
use uuid::Uuid;

#[derive(Clone)]
pub struct ReviewsState {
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

pub async fn find_by_product(
    State(s): State<ReviewsState>,
    ctx: Option<Extension<TenantContext>>,
    Path(p1): Path<String>,
    Query(q): Query<PageQuery>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    // Controller parseInt/defaults, service clamps.
    let page = q.page.as_deref().and_then(parse_int_js).unwrap_or(1).max(1);
    let limit = q
        .limit
        .as_deref()
        .and_then(parse_int_js)
        .unwrap_or(10)
        .clamp(1, 100);
    let out = with_tenant(&s.db, t, ro(), |conn| {
        Box::pin(async move { repo::by_product_slug(conn, t, &p1, page, limit).await })
    })
    .await?;
    let (data, total) = out.ok_or_else(|| ApiError::not_found("Product not found"))?;
    Ok(Json(json!({
        "data": data,
        "meta": {"total": total, "page": page, "limit": limit,
                 "totalPages": (total + limit - 1) / limit},
    })))
}

pub async fn find_latest(
    State(s): State<ReviewsState>,
    ctx: Option<Extension<TenantContext>>,
    Query(q): Query<PageQuery>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    let limit = q
        .limit
        .as_deref()
        .and_then(parse_int_js)
        .filter(|n| *n != 0)
        .unwrap_or(6)
        .clamp(1, 100);
    let rows = with_tenant(&s.db, t, ro(), |conn| {
        Box::pin(async move { repo::latest(conn, t, limit).await })
    })
    .await?;
    Ok(Json(Value::Array(rows)))
}

pub async fn find_all(
    State(s): State<ReviewsState>,
    ctx: Option<Extension<TenantContext>>,
    Query(q): Query<ListQuery>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    // Service: page = query.page || 1; perPage clamp with || 10.
    let page = q
        .page
        .as_deref()
        .and_then(parse_int_js)
        .filter(|n| *n != 0)
        .unwrap_or(1);
    let per_page = q
        .per_page
        .as_deref()
        .and_then(parse_int_js)
        .filter(|n| *n != 0)
        .unwrap_or(10)
        .clamp(1, 100);
    let approved = match q.status.as_deref() {
        Some("pending") => Some(false),
        Some("approved") => Some(true),
        _ => None,
    };
    let search = q
        .search
        .as_deref()
        .map(str::trim)
        .filter(|v| !v.is_empty())
        .map(str::to_string);
    let product_id = q.product_id.clone();
    let (data, total) = with_tenant(&s.db, t, ro(), |conn| {
        Box::pin(async move {
            repo::find_all(
                conn,
                t,
                page,
                per_page,
                approved,
                product_id.as_deref(),
                search.as_deref(),
            )
            .await
        })
    })
    .await?;
    Ok(Json(json!({
        "data": data,
        "meta": {"total": total, "page": page, "perPage": per_page,
                 "totalPages": (total + per_page - 1) / per_page},
    })))
}

pub async fn create(
    State(s): State<ReviewsState>,
    ctx: Option<Extension<TenantContext>>,
    Json(body): Json<CreateReviewBody>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    let v = validate_create(&body)?;
    // Node: customerName || 'Verified Buyer'; duplicate check uses
    // the provided name only when truthy.
    let dup_name = v.customer_name.clone().filter(|n| !n.is_empty());
    let stored_name = dup_name
        .clone()
        .unwrap_or_else(|| "Verified Buyer".to_string());
    let row = with_tenant(&s.db, t, TxOptions::default(), |conn| {
        Box::pin(async move {
            let product: Option<(String,)> = sqlx::query_as(
                "SELECT p.id FROM \"Product\" p \
                 WHERE p.tenant_id=$1::uuid AND p.id=$2 LIMIT 1",
            )
            .bind(t)
            .bind(&v.product_id)
            .fetch_optional(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            if product.is_none() {
                return Err(ApiError::not_found("Product not found"));
            }
            let dup: Option<(String,)> = sqlx::query_as(
                "SELECT r.id FROM \"reviews\" r \
                 WHERE r.tenant_id=$1::uuid AND r.\"productId\"=$2 \
                   AND (r.mobile=$3 OR ($4::text IS NOT NULL AND r.\"customerName\"=$4)) \
                 LIMIT 1",
            )
            .bind(t)
            .bind(&v.product_id)
            .bind(&v.mobile)
            .bind(&dup_name)
            .fetch_optional(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            if dup.is_some() {
                return Err(ApiError::bad("You have already reviewed this product"));
            }
            let sql = format!(
                "INSERT INTO \"reviews\" AS r \
                 (tenant_id,id,\"productId\",\"customerName\",rating,text,mobile,\
                  approved,created_at) \
                 VALUES ($1::uuid,$2,$3,$4,$5,$6,$7,false,(now() AT TIME ZONE 'UTC')) \
                 RETURNING {} AS j",
                repo::FULL_JSON
            );
            let r: (Value,) = sqlx::query_as(sqlx::AssertSqlSafe(sql.as_str()))
                .bind(t)
                .bind(Uuid::new_v4().to_string())
                .bind(&v.product_id)
                .bind(&stored_name)
                .bind(v.rating)
                .bind(&v.text)
                .bind(&v.mobile)
                .fetch_one(&mut *conn)
                .await
                .map_err(repo::db_err)?;
            Ok::<_, ApiError>(r.0)
        })
    })
    .await?;
    Ok(Json(row))
}

pub async fn approve(
    State(s): State<ReviewsState>,
    ctx: Option<Extension<TenantContext>>,
    Path(p1): Path<String>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    let row = with_tenant(&s.db, t, TxOptions::default(), |conn| {
        Box::pin(async move {
            let sql = format!(
                "UPDATE \"reviews\" AS r SET approved=true \
                 WHERE r.tenant_id=$1::uuid AND r.id=$2 RETURNING {} AS j",
                repo::FULL_JSON
            );
            let r: Option<(Value,)> = sqlx::query_as(sqlx::AssertSqlSafe(sql.as_str()))
                .bind(t)
                .bind(&p1)
                .fetch_optional(&mut *conn)
                .await
                .map_err(repo::db_err)?;
            r.map(|x| x.0)
                .ok_or_else(|| ApiError::not_found("Review not found"))
        })
    })
    .await?;
    Ok(Json(row))
}

pub async fn remove(
    State(s): State<ReviewsState>,
    ctx: Option<Extension<TenantContext>>,
    Path(p1): Path<String>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    // Node: exists leg 404s before bridge notify, delete re-checks.
    let exists = with_tenant(&s.db, t, ro(), |conn| {
        let id = p1.clone();
        Box::pin(async move { repo::exists(conn, t, &id).await })
    })
    .await?;
    if !exists {
        return Err(ApiError::not_found("Review not found"));
    }
    let row = with_tenant(&s.db, t, TxOptions::default(), |conn| {
        Box::pin(async move {
            let sql = format!(
                "DELETE FROM \"reviews\" AS r \
                 WHERE r.tenant_id=$1::uuid AND r.id=$2 RETURNING {} AS j",
                repo::FULL_JSON
            );
            let r: Option<(Value,)> = sqlx::query_as(sqlx::AssertSqlSafe(sql.as_str()))
                .bind(t)
                .bind(&p1)
                .fetch_optional(&mut *conn)
                .await
                .map_err(repo::db_err)?;
            r.map(|x| x.0)
                .ok_or_else(|| ApiError::not_found("Review not found"))
        })
    })
    .await?;
    Ok(Json(row))
}
