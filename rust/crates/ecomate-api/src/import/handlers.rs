//! Thin import handlers (Node import.controller.ts). Upload
//! validation exact (file presence, mime/ext, empty CSV);
//! CSV processing (products/orders, incl. dry-run header
//! validation inside importFromCsv) is honest 501 — no job is
//! created, so status stays Node's unknown-job response.
use super::dto::*;
use super::repo;
use crate::tenant_middleware::TenantContext;
use axum::Json;
use axum::body::Bytes;
use axum::extract::{Extension, Path, Query, State};
use axum::http::HeaderMap;
use ecomate_core::error::HttpError;
use ecomate_db::DbPool;
use serde::Deserialize;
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
    State(_s): State<ImportState>,
    ctx: Option<Extension<TenantContext>>,
    Query(q): Query<ProductsQuery>,
    headers: HeaderMap,
    body: Bytes,
) -> HandlerResult {
    let _t = tenant(&ctx)?;
    let (_csv, _rows) = validated_csv(&headers, &body)?;
    let _mode = if q.mode.as_deref() == Some("update") {
        "update"
    } else {
        "create"
    };
    let _dry_run = q.dry_run.as_deref() == Some("true");
    Err(ApiError::not_implemented(
        "not yet ported (import products CSV processing leg: ImportService.importFromCsv incl. dry-run validation + background job progress)",
    ))
}

pub async fn import_orders(
    State(_s): State<ImportState>,
    ctx: Option<Extension<TenantContext>>,
    headers: HeaderMap,
    body: Bytes,
) -> HandlerResult {
    let _t = tenant(&ctx)?;
    let (_csv, _rows) = validated_csv(&headers, &body)?;
    Err(ApiError::not_implemented(
        "not yet ported (import orders CSV processing leg: OrderImportService.importFromCsv + background job progress)",
    ))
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
