//! Thin tenants handlers: extract -> role gate -> platform tx -> repo.

use axum::Json;
use axum::extract::{Extension, Path, Query, State};
use ecomate_core::error::HttpError;
use serde_json::{Value, json};
use uuid::Uuid;

use super::dto::{
    TENANT_STATUSES, TenantListQuery, clamp_limit, clamp_page, like_pattern, normalise_status,
};
use super::repo;
use crate::error::{ApiError, HandlerResult};
use crate::operator::{OperatorContext, require_read};
use crate::state::PlatformState;

pub(super) fn parse_id(raw: &str) -> Result<Uuid, ApiError> {
    // Node ParseUUIDPipe: 400 on malformed uuid.
    raw.parse::<Uuid>().map_err(|_| {
        ApiError(HttpError::bad_request(
            "Validation failed (uuid is expected)",
        ))
    })
}

/// GET /api/tenants (READ_ROLES)
pub async fn list_tenants(
    State(state): State<PlatformState>,
    ctx: Option<Extension<OperatorContext>>,
    Query(q): Query<TenantListQuery>,
) -> HandlerResult {
    let op = require_read(&ctx)?;
    let page = clamp_page(q.page.as_deref());
    let limit = clamp_limit(q.limit.as_deref());
    let status =
        normalise_status(q.status.as_deref()).map_err(|m| ApiError(HttpError::bad_request(m)))?;
    let pattern = q
        .search
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(like_pattern);
    let (data, total) = state
        .read(&op, "tenants.list", |conn| {
            Box::pin(async move {
                repo::list_tenants(conn, page, limit, status.as_deref(), pattern.as_deref()).await
            })
        })
        .await?;
    Ok(Json(json!({
        "data": data,
        "meta": { "page": page, "limit": limit, "total": total,
                  "totalPages": (total + limit - 1) / limit }
    })))
}

/// GET /api/tenants/summary (READ_ROLES)
pub async fn summary(
    State(state): State<PlatformState>,
    ctx: Option<Extension<OperatorContext>>,
) -> HandlerResult {
    let op = require_read(&ctx)?;
    let (grouped, recent) = state
        .read(&op, "tenants.summary", |conn| {
            Box::pin(async move {
                let grouped = repo::status_counts(conn).await?;
                let (recent, _) = repo::list_tenants(conn, 1, 8, None, None).await?;
                Ok::<_, ApiError>((grouped, recent))
            })
        })
        .await?;
    // Zero-fill every status: overview reads counts.ACTIVE etc.
    // directly; a missing key is undefined arithmetic/crash.
    let mut counts: serde_json::Map<String, Value> = TENANT_STATUSES
        .iter()
        .map(|s| ((*s).to_string(), json!(0)))
        .collect();
    let mut total = 0i64;
    for (status, count) in grouped {
        counts.insert(status, json!(count));
        total += count;
    }
    Ok(Json(json!({
        "total": total, "counts": Value::Object(counts), "recent": recent
    })))
}

/// GET /api/tenants/:id (READ_ROLES)
pub async fn detail_tenant(
    State(state): State<PlatformState>,
    ctx: Option<Extension<OperatorContext>>,
    Path(id): Path<String>,
) -> HandlerResult {
    let op = require_read(&ctx)?;
    let id = parse_id(&id)?;
    let tenant = state
        .read(&op, "tenants.detail", |conn| {
            Box::pin(async move { repo::detail_tenant(conn, id).await })
        })
        .await?
        .ok_or_else(|| ApiError::not_found("Tenant"))?;
    Ok(Json(tenant))
}
