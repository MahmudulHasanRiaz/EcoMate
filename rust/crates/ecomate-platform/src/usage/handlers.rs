//! Usage handlers (wave 28 lane 2): READ_ROLES reads,
//! WRITE_ROLES overrides/refresh, real SQL legs in repo.rs.
//! Refresh ends in a named conditional 501 after its SQL probe
//! (tenant-backend metering recompute seam absent).

use axum::Json;
use axum::extract::{Extension, Path, State};
use ecomate_core::error::HttpError;
use serde_json::Value;

use super::repo;
use crate::error::{ApiError, HandlerResult};
use crate::operator::{OperatorContext, WRITE_ROLES, require_read, require_roles};
use crate::state::PlatformState;

fn bad(message: impl Into<String>) -> ApiError {
    ApiError(HttpError::bad_request(message))
}

/// GET /api/usage/overview
pub async fn overview(
    State(state): State<PlatformState>,
    ctx: Option<Extension<OperatorContext>>,
) -> HandlerResult {
    let op = require_read(&ctx)?;
    let out = state
        .read(&op, "usage.overview", |conn| {
            Box::pin(async move { repo::overview(conn).await })
        })
        .await?;
    Ok(Json(out))
}

/// GET /api/usage/tenants/{id}
pub async fn tenant_usage(
    State(state): State<PlatformState>,
    ctx: Option<Extension<OperatorContext>>,
    Path(id): Path<String>,
) -> HandlerResult {
    let op = require_read(&ctx)?;
    let out = state
        .read(&op, "usage.tenant", |conn| {
            Box::pin(async move { repo::tenant_usage(conn, &id).await })
        })
        .await?;
    Ok(Json(out))
}

/// PUT /api/usage/tenants/{id}/overrides/{key}
pub async fn put_override(
    State(state): State<PlatformState>,
    ctx: Option<Extension<OperatorContext>>,
    Path((id, key)): Path<(String, String)>,
    Json(body): Json<Value>,
) -> HandlerResult {
    let op = require_roles(&ctx, &WRITE_ROLES)?;
    let raw = body.get("value").ok_or_else(|| bad("value is required"))?;
    let value = match raw.as_i64() {
        Some(v) => v,
        None => match raw.as_f64() {
            Some(v) if v.is_finite() && v.fract() == 0.0 => v as i64,
            _ => return Err(bad("value must be a non-negative integer")),
        },
    };
    let note = body
        .get("note")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string);
    if note.as_ref().is_some_and(|n| n.chars().count() > 500) {
        return Err(bad("note must be shorter than or equal to 500 characters"));
    }
    let mut out = state
        .write(&op, "usage.override.put", |conn| {
            Box::pin(
                async move { repo::put_override(conn, &id, &key, value, note.as_deref()).await },
            )
        })
        .await?;
    // Node: refresh push after commit, envelope {override, refresh}.
    out["refresh"] = crate::proxy::push_entitlement_refresh().await;
    Ok(Json(out))
}

/// DELETE /api/usage/tenants/{id}/overrides/{key}
pub async fn delete_override(
    State(state): State<PlatformState>,
    ctx: Option<Extension<OperatorContext>>,
    Path((id, key)): Path<(String, String)>,
) -> HandlerResult {
    let op = require_roles(&ctx, &WRITE_ROLES)?;
    let mut out = state
        .write(&op, "usage.override.delete", |conn| {
            Box::pin(async move { repo::delete_override(conn, &id, &key).await })
        })
        .await?;
    // Node: refresh push after commit, envelope {cleared, refresh}.
    out["refresh"] = crate::proxy::push_entitlement_refresh().await;
    Ok(Json(out))
}

/// POST /api/usage/refresh — conditional 501 (metering seam).
pub async fn refresh(
    State(state): State<PlatformState>,
    ctx: Option<Extension<OperatorContext>>,
) -> HandlerResult {
    let op = require_roles(&ctx, &WRITE_ROLES)?;
    let out = state
        .write(&op, "usage.refresh", |conn| {
            Box::pin(async move { repo::refresh_probe(conn, None).await })
        })
        .await?;
    Ok(Json(out))
}

/// POST /api/usage/tenants/{id}/refresh — conditional 501.
pub async fn tenant_refresh(
    State(state): State<PlatformState>,
    ctx: Option<Extension<OperatorContext>>,
    Path(id): Path<String>,
) -> HandlerResult {
    let op = require_roles(&ctx, &WRITE_ROLES)?;
    let out = state
        .write(&op, "usage.refresh.tenant", |conn| {
            Box::pin(async move { repo::refresh_probe(conn, Some(&id)).await })
        })
        .await?;
    Ok(Json(out))
}
