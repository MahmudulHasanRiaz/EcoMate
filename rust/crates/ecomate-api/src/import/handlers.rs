//! Thin import handlers (Node import.controller.ts): upload
//! validation exact, dry-run products synchronous, real imports
//! run in background with job progress/completion/failure in the
//! in-memory registry.
use super::dto::*;
use super::{customers, orders, products, repo};
use crate::tenant_middleware::TenantContext;
use axum::Json;
use axum::body::Bytes;
use axum::extract::{Extension, Path, Query, State};
use axum::http::HeaderMap;
use ecomate_core::error::HttpError;
use ecomate_db::DbPool;
use serde::Deserialize;
use serde_json::json;
use std::sync::Arc;
use uuid::Uuid;

#[derive(Clone)]
pub struct ImportState {
    pub db: Arc<DbPool>,
}

fn tenant(ctx: &Option<Extension<TenantContext>>) -> Result<Uuid, ApiError> {
    ctx.as_ref()
        .and_then(|Extension(c)| c.tenant_id.parse().ok())
        .ok_or_else(|| ApiError(HttpError::forbidden("Tenant context required")))
}

/// Node controller upload validation, shared by both imports.
/// Returns (csv content, estimated rows).
fn validated_csv(headers: &HeaderMap, body: &Bytes) -> Result<(String, i64), ApiError> {
    let content_type = headers
        .get(axum::http::header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("");
    let file =
        parse_multipart(content_type, body).ok_or_else(|| ApiError::bad("CSV file is required"))?;
    let allowed_mime = ["text/csv", "text/plain", "application/csv"];
    let allowed_ext = file.filename.to_lowercase().ends_with(".csv");
    if !allowed_mime.contains(&file.mimetype.as_str()) && !allowed_ext {
        return Err(ApiError::bad("Only CSV files are allowed"));
    }
    // Node buffer.toString('utf-8') replaces invalid sequences.
    let csv = String::from_utf8_lossy(&file.content).into_owned();
    if csv.trim().is_empty() {
        return Err(ApiError::bad("CSV file is empty"));
    }
    let rows = estimate_csv_rows(&csv);
    Ok((csv, rows))
}

#[derive(Debug, Default, Deserialize)]
pub struct ProductsQuery {
    pub mode: Option<String>,
    #[serde(rename = "dryRun")]
    pub dry_run: Option<String>,
}

pub async fn import_products(
    State(s): State<ImportState>,
    ctx: Option<Extension<TenantContext>>,
    Query(q): Query<ProductsQuery>,
    headers: HeaderMap,
    body: Bytes,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    let (csv, rows) = validated_csv(&headers, &body)?;
    let mode = if q.mode.as_deref() == Some("update") {
        "update"
    } else {
        "create"
    };
    let dry_run = q.dry_run.as_deref() == Some("true");
    // Node creates the job before the dry-run branch (a dry-run job
    // stays pending and is never returned to the caller).
    let job_id = repo::create_job("products", rows);
    let ctx = Ctx {
        db: s.db.clone(),
        tenant: t,
    };
    if dry_run {
        let (summary, errors) = products::import_from_csv(&ctx, &csv, mode, true, &|_| {})
            .await
            .map_err(|e| ApiError::bad(e.0))?;
        return Ok(Json(json!({
            "status": "completed",
            "summary": summary,
            "errors": errors,
        })));
    }
    let progress_job = job_id.clone();
    let spawn_job = job_id.clone();
    tokio::spawn(async move {
        let on_progress = |processed: i64| repo::update_progress(&progress_job, processed);
        match products::import_from_csv(&ctx, &csv, mode, false, &on_progress).await {
            Ok((summary, errors)) => repo::complete_job(&spawn_job, summary, errors),
            Err(e) => repo::fail_job(&spawn_job, e.0),
        }
    });
    Ok(Json(json!({
        "jobId": job_id, "status": "processing", "message": "Import started",
    })))
}

pub async fn import_orders(
    State(s): State<ImportState>,
    ctx: Option<Extension<TenantContext>>,
    headers: HeaderMap,
    body: Bytes,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    let (csv, rows) = validated_csv(&headers, &body)?;
    let job_id = repo::create_job("orders", rows);
    let ctx = Ctx {
        db: s.db.clone(),
        tenant: t,
    };
    let progress_job = job_id.clone();
    let spawn_job = job_id.clone();
    tokio::spawn(async move {
        let on_progress = |processed: i64| repo::update_progress(&progress_job, processed);
        match orders::import_from_csv(&ctx, &csv, &on_progress).await {
            Ok((summary, errors)) => repo::complete_job(&spawn_job, summary, errors),
            Err(e) => repo::fail_job(&spawn_job, e.0),
        }
    });
    Ok(Json(json!({
        "jobId": job_id, "status": "processing", "message": "Import started",
    })))
}

pub async fn get_job_status(
    State(_s): State<ImportState>,
    ctx: Option<Extension<TenantContext>>,
    Path(p1): Path<String>,
) -> HandlerResult {
    let _t = tenant(&ctx)?;
    match repo::job_json(&p1) {
        Some(job) => Ok(Json(job)),
        // Node: BadRequestException, not 404.
        None => Err(ApiError::bad("Job not found")),
    }
}

/// POST /api/import/customers — synchronous capped import with a
/// created/skipped/errors report (idempotent re-import). No job
/// registry: the dialog renders the report directly.
pub async fn import_customers(
    State(s): State<ImportState>,
    ctx: Option<Extension<TenantContext>>,
    headers: HeaderMap,
    body: Bytes,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    let (csv, _rows) = validated_csv(&headers, &body)?;
    let ctx = Ctx {
        db: s.db.clone(),
        tenant: t,
    };
    let report = customers::import_customers_csv(&ctx, &csv)
        .await
        .map_err(|e| ApiError::bad(e.0))?;
    Ok(Json(report))
}
