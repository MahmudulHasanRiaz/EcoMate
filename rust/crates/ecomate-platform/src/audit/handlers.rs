//! Audit handlers: list/detail READ_ROLES, export WRITE_ROLES
//! (SUPERADMIN+BILLING, Node EXPORT_ROLES). Real "AuditLog" SQL
//! via the PlatformState audit tx (read-only).

use axum::Json;
use axum::extract::{Extension, Path, Query, State};
use axum::http::{StatusCode, header};
use axum::response::{IntoResponse, Response};
use ecomate_core::error::HttpError;
use serde_json::{Value, json};

use super::dto::{AuditQuery, redact, to_csv, validate_export_format};
use super::repo;
use crate::error::{ApiError, HandlerResult};
use crate::operator::{OperatorContext, WRITE_ROLES, require_read, require_roles};
use crate::state::PlatformState;

/// GET /api/audit (paginated, newest first).
pub async fn list_audit(
    State(state): State<PlatformState>,
    ctx: Option<Extension<OperatorContext>>,
    Query(q): Query<AuditQuery>,
) -> HandlerResult {
    let op = require_read(&ctx)?;
    let (page, limit) = (q.page(), q.limit());
    let (rows, total) = state
        .read(&op, "audit.read", |conn| {
            Box::pin(async move { repo::list_audit(conn, &q).await })
        })
        .await?;
    Ok(Json(json!({
        "data": rows,
        "total": total,
        "page": page,
        "limit": limit,
    })))
}

/// GET /api/audit/{id}
pub async fn detail_audit(
    State(state): State<PlatformState>,
    ctx: Option<Extension<OperatorContext>>,
    Path(id): Path<String>,
) -> HandlerResult {
    let op = require_read(&ctx)?;
    // Non-uuid id can never match the uuid PK: Node 404 shape.
    if uuid::Uuid::parse_str(&id).is_err() {
        return Err(ApiError(HttpError::not_found("Audit log not found")));
    }
    let row = state
        .read(&op, "audit.read", |conn| {
            Box::pin(async move { repo::audit_by_id(conn, &id).await })
        })
        .await?;
    match row {
        Some(row) => Ok(Json(row)),
        None => Err(ApiError(HttpError::not_found("Audit log not found"))),
    }
}

/// GET /api/audit/export?format=csv|json (EXPORT_ROLES).
/// Secret-bearing before/after keys are redacted in both formats.
pub async fn export_audit(
    State(state): State<PlatformState>,
    ctx: Option<Extension<OperatorContext>>,
    Query(q): Query<AuditQuery>,
) -> Result<Response, ApiError> {
    let op = require_roles(&ctx, &WRITE_ROLES)?;
    let format = validate_export_format(q.format.as_deref())
        .map_err(|m| ApiError(HttpError::bad_request(m)))?;
    let rows = state
        .read(&op, "audit.export", |conn| {
            Box::pin(async move { repo::export_audit(conn, &q, 10_000).await })
        })
        .await?;
    if format == "json" {
        let redacted: Vec<Value> = rows
            .into_iter()
            .map(|mut row| {
                row["before"] = redact(&row["before"]);
                row["after"] = redact(&row["after"]);
                row
            })
            .collect();
        return Ok((
            StatusCode::OK,
            [
                (header::CONTENT_TYPE, "application/json"),
                (
                    header::CONTENT_DISPOSITION,
                    "attachment; filename=\"audit-log.json\"",
                ),
            ],
            Json(Value::Array(redacted)),
        )
            .into_response());
    }
    Ok((
        StatusCode::OK,
        [
            (header::CONTENT_TYPE, "text/csv; charset=utf-8"),
            (
                header::CONTENT_DISPOSITION,
                "attachment; filename=\"audit-log.csv\"",
            ),
        ],
        to_csv(&rows),
    )
        .into_response())
}
