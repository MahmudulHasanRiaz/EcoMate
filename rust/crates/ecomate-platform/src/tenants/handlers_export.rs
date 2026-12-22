//! Tenant export handlers (READ_ROLES): sync file download,
//! async job start/progress/download (Node StreamableFile shapes).

use axum::Json;
use axum::extract::{Extension, Path, State};
use axum::http::{StatusCode, header};
use axum::response::Response;
use ecomate_core::error::HttpError;
use serde_json::json;

use super::export;
use super::handlers::parse_id;
use crate::error::{ApiError, HandlerResult};
use crate::operator::{OperatorContext, require_read};
use crate::state::PlatformState;

async fn file_response(
    path: &std::path::Path,
    filename: &str,
    size_bytes: Option<i64>,
) -> Result<Response, ApiError> {
    let bytes = tokio::fs::read(path)
        .await
        .map_err(|_| ApiError(HttpError::not_found("Export file is no longer available")))?;
    let content_type = if filename.ends_with(".enc") {
        "application/octet-stream"
    } else {
        "application/json"
    };
    let mut builder = Response::builder()
        .status(StatusCode::OK)
        .header(header::CONTENT_TYPE, content_type)
        .header(
            header::CONTENT_DISPOSITION,
            format!("attachment; filename=\"{filename}\""),
        );
    if let Some(size) = size_bytes {
        builder = builder.header(header::CONTENT_LENGTH, size.to_string());
    }
    builder
        .body(axum::body::Body::from(bytes))
        .map_err(|_| ApiError(HttpError::internal()))
}

/// GET /api/tenants/{id}/export (READ_ROLES) — sync export file.
pub async fn export_tenant(
    State(state): State<PlatformState>,
    ctx: Option<Extension<OperatorContext>>,
    Path(id): Path<String>,
) -> Result<Response, ApiError> {
    let op = require_read(&ctx)?;
    let id = parse_id(&id)?;
    let file = export::export_to_file(&state, id).await?;
    export::audit_export(&state, &op, id).await;
    file_response(&file.path, &file.filename, Some(file.size_bytes)).await
}

/// POST /api/tenants/{id}/exports (READ_ROLES) — async start;
/// a running export for the tenant returns its job id.
pub async fn start_export(
    State(state): State<PlatformState>,
    ctx: Option<Extension<OperatorContext>>,
    Path(id): Path<String>,
) -> HandlerResult {
    let op = require_read(&ctx)?;
    let id = parse_id(&id)?;
    if let Some(running) = export::running_for(id) {
        return Ok(Json(json!({"jobId": running.job_id})));
    }
    let job_id = export::start(id);
    let task_state = state.clone();
    tokio::spawn(async move {
        match export::run_export(&task_state, Some(job_id), id).await {
            Ok(result) => {
                export::complete(job_id, &result);
                export::audit_export(&task_state, &op, id).await;
            }
            Err(e) => export::fail(job_id, e.0.message.as_str().unwrap_or("export failed")),
        }
    });
    Ok(Json(json!({"jobId": job_id})))
}

/// GET /api/tenants/{id}/exports/{jobId} (READ_ROLES)
pub async fn export_progress(
    ctx: Option<Extension<OperatorContext>>,
    Path((id, job_id)): Path<(String, String)>,
) -> HandlerResult {
    require_read(&ctx)?;
    let id = parse_id(&id)?;
    let job_id = parse_id(&job_id)?;
    let progress = export::get(job_id)
        .filter(|p| p.tenant_id == id)
        .ok_or_else(|| ApiError::not_found("Export job"))?;
    Ok(Json(progress.to_json()))
}

/// GET /api/tenants/{id}/exports/{jobId}/download (READ_ROLES)
pub async fn download_export(
    ctx: Option<Extension<OperatorContext>>,
    Path((id, job_id)): Path<(String, String)>,
) -> Result<Response, ApiError> {
    require_read(&ctx)?;
    let id = parse_id(&id)?;
    let job_id = parse_id(&job_id)?;
    let progress = export::get(job_id)
        .filter(|p| p.tenant_id == id)
        .ok_or_else(|| ApiError::not_found("Export job"))?;
    if progress.status != "done" {
        return Err(ApiError(HttpError::bad_request(format!(
            "Export is {}; download is available when it is done",
            progress.status
        ))));
    }
    let (Some(path), Some(filename)) = (progress.path.clone(), progress.filename.clone()) else {
        return Err(ApiError(HttpError::not_found(
            "Export file is no longer available",
        )));
    };
    file_response(&path, &filename, None).await
}
