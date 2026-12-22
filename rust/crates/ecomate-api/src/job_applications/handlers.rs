//! Thin job-application handlers (Node job-applications
//! .service.ts admin legs). CV file storage is the external
//! leg: honest 501 after Node existence/namespace checks; the
//! cvUrl reference is left untouched on delete.
use super::dto::*;
use super::repo;
use crate::guard::AuthUser;
use crate::tenant_middleware::TenantContext;
use axum::Json;
use axum::extract::{Extension, Path, Query, State};
use ecomate_core::error::HttpError;
use ecomate_db::{AccessMode, DbPool, TxOptions, with_tenant};
use serde_json::json;
use std::sync::Arc;
use uuid::Uuid;

#[derive(Clone)]
pub struct JobApplicationsState {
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
fn assert_careers(ctx: &Option<Extension<TenantContext>>) -> Result<(), ApiError> {
    if let Some(Extension(c)) = ctx
        && let Some(features) = &c.record.features
    {
        let has = |k: &str| features.iter().any(|f| f == k || f == "*");
        if !has("admin_hr") {
            return Err(ApiError::forbidden(
                "Feature \"admin_hr\" is not included in your plan",
            ));
        }
        if !has("admin_hr_careers") {
            return Err(ApiError::forbidden(
                "Feature \"admin_hr_careers\" is not included in your plan",
            ));
        }
    }
    Ok(())
}

pub async fn list(
    State(s): State<JobApplicationsState>,
    ctx: Option<Extension<TenantContext>>,
    Query(q): Query<ListQuery>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    assert_careers(&ctx)?;
    let page = to_page(q.page.as_deref());
    let per_page = to_per_page(q.per_page.as_deref());
    let (data, total) = with_tenant(&s.db, t, ro(), |conn| {
        Box::pin(async move {
            repo::list_admin(
                conn,
                t,
                q.job_id.as_deref(),
                q.status.as_deref(),
                page,
                per_page,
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

pub async fn find_one(
    State(s): State<JobApplicationsState>,
    ctx: Option<Extension<TenantContext>>,
    Path(p1): Path<String>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    assert_careers(&ctx)?;
    let row = with_tenant(&s.db, t, ro(), |conn| {
        Box::pin(async move { repo::find_admin(conn, t, &p1).await })
    })
    .await?;
    row.map(Json)
        .ok_or_else(|| ApiError::not_found("Application not found"))
}

pub async fn update(
    State(s): State<JobApplicationsState>,
    ctx: Option<Extension<TenantContext>>,
    user: Option<Extension<AuthUser>>,
    Path(p1): Path<String>,
    Json(body): Json<UpdateBody>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    assert_careers(&ctx)?;
    validate_update(&body)?;
    let reviewer_id = user.map(|Extension(u)| u.user_id);
    let note_present = body.internal_note.is_some();
    let note = body.internal_note.clone().flatten();
    let row = with_tenant(&s.db, t, TxOptions::default(), |conn| {
        Box::pin(async move {
            let current: Option<(String, Option<String>)> = sqlx::query_as(
                "SELECT a.status, a.\"reviewedById\" FROM \"JobApplication\" a \
                 WHERE a.tenant_id=$1::uuid AND a.id=$2 LIMIT 1",
            )
            .bind(t)
            .bind(&p1)
            .fetch_optional(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            let (existing_status, existing_reviewer) =
                current.ok_or_else(|| ApiError::not_found("Application not found"))?;
            if let Some(status) = &body.status
                && status != &existing_status
                && !transition_allowed(&existing_status, status)
            {
                return Err(ApiError::bad(format!(
                    "Cannot move an application from {existing_status} to {status}"
                )));
            }
            let updated: Option<(String,)> = sqlx::query_as(
                "UPDATE \"JobApplication\" a SET \
                   \"reviewedById\"=$3, \"reviewedAt\"=(now() AT TIME ZONE 'UTC'), \
                   status=CASE WHEN $4::boolean THEN $5 ELSE a.status END, \
                   \"internalNote\"=CASE WHEN $6::boolean THEN $7 ELSE a.\"internalNote\" END, \
                   \"updatedAt\"=(now() AT TIME ZONE 'UTC') \
                 WHERE a.tenant_id=$1::uuid AND a.id=$2 RETURNING a.id",
            )
            .bind(t)
            .bind(&p1)
            .bind(reviewer_id.clone().or(existing_reviewer))
            .bind(body.status.is_some())
            .bind(&body.status)
            .bind(note_present)
            .bind(&note)
            .fetch_optional(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            if updated.is_none() {
                return Err(ApiError::not_found("Application not found"));
            }
            repo::list_shape(conn, t, &p1)
                .await?
                .ok_or_else(|| ApiError::not_found("Application not found"))
        })
    })
    .await?;
    Ok(Json(row))
}

pub async fn download_cv(
    State(s): State<JobApplicationsState>,
    ctx: Option<Extension<TenantContext>>,
    Path(p1): Path<String>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    assert_careers(&ctx)?;
    let meta = with_tenant(&s.db, t, ro(), |conn| {
        Box::pin(async move { repo::cv_meta(conn, t, &p1).await })
    })
    .await?;
    let (cv_url, _original) = meta.ok_or_else(|| ApiError::not_found("Application not found"))?;
    let cv_url =
        cv_url.ok_or_else(|| ApiError::not_found("CV not available for this application"))?;
    if !cv_url.starts_with("private-local/") {
        return Err(ApiError::forbidden("CV storage location is not permitted"));
    }
    Err(ApiError::not_implemented(
        "CV download from private storage is not implemented in the Rust service yet",
    ))
}

pub async fn delete_cv(
    State(s): State<JobApplicationsState>,
    ctx: Option<Extension<TenantContext>>,
    Path(p1): Path<String>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    assert_careers(&ctx)?;
    let meta = with_tenant(&s.db, t, ro(), |conn| {
        Box::pin(async move { repo::cv_meta(conn, t, &p1).await })
    })
    .await?;
    let (cv_url, _original) = meta.ok_or_else(|| ApiError::not_found("Application not found"))?;
    if cv_url.is_none() {
        return Err(ApiError::bad("This application has no CV to delete"));
    }
    Err(ApiError::not_implemented(
        "CV deletion from private storage is not implemented in the Rust service yet",
    ))
}
