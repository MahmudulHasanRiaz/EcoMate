//! Usage handlers: READ_ROLES reads, WRITE_ROLES overrides and
//! refresh. Refresh fetches tenant backends outside any tx
//! (repo::refresh_tenant / refresh_all).

use std::collections::HashMap;

use axum::Json;
use axum::extract::{Extension, Path, Query, State};
use ecomate_core::error::HttpError;
use serde_json::Value;

use super::repo::{self, UsageIdentity};
use crate::error::{ApiError, HandlerResult};
use crate::operator::{OperatorContext, WRITE_ROLES, require_read, require_roles};
use crate::state::PlatformState;

fn bad(message: impl Into<String>) -> ApiError {
    ApiError(HttpError::bad_request(message))
}

/// Node ParseUUIDPipe.
fn parse_uuid(id: &str) -> Result<String, ApiError> {
    uuid::Uuid::parse_str(id)
        .map(|u| u.to_string())
        .map_err(|_| bad("Validation failed (uuid is expected)"))
}

/// Node `Number(days)`: absent → undefined (default), empty → 0,
/// invalid → NaN (default in window_days).
fn days_param(query: &HashMap<String, String>) -> i64 {
    let value = query.get("days").map(|raw| {
        let trimmed = raw.trim();
        if trimmed.is_empty() {
            0.0
        } else {
            trimmed.parse::<f64>().unwrap_or(f64::NAN)
        }
    });
    repo::window_days(value)
}

/// GET /api/usage/overview?days=
pub async fn overview(
    State(state): State<PlatformState>,
    ctx: Option<Extension<OperatorContext>>,
    Query(query): Query<HashMap<String, String>>,
) -> HandlerResult {
    let op = require_read(&ctx)?;
    let days = days_param(&query);
    let out = state
        .read(&op, "usage.overview", |conn| {
            Box::pin(async move { repo::overview(conn, days).await })
        })
        .await?;
    Ok(Json(out))
}

/// GET /api/usage/tenants/{id}?days=
pub async fn tenant_usage(
    State(state): State<PlatformState>,
    ctx: Option<Extension<OperatorContext>>,
    Path(id): Path<String>,
    Query(query): Query<HashMap<String, String>>,
) -> HandlerResult {
    let op = require_read(&ctx)?;
    let id = parse_uuid(&id)?;
    let days = days_param(&query);
    let out = state
        .read(&op, "usage.tenant", |conn| {
            Box::pin(async move { repo::tenant_usage(conn, &id, days).await })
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
    let id = parse_uuid(&id)?;
    let raw = body.get("value").ok_or_else(|| bad("value is required"))?;
    let value = match raw.as_i64() {
        Some(v) => v,
        None => match raw.as_f64() {
            Some(v) if v.is_finite() && v.fract() == 0.0 && v.abs() < 9.0e18 => v as i64,
            _ => {
                return Err(bad(
                    "A limit override must be a finite non-negative whole number",
                ));
            }
        },
    };
    if value < 0 {
        return Err(bad(
            "A limit override must be a finite non-negative whole number",
        ));
    }
    let note = match body.get("note") {
        None | Some(Value::Null) => None,
        Some(Value::String(text)) => {
            let trimmed = text.trim();
            if trimmed.chars().count() > 500 {
                return Err(bad("note must be shorter than or equal to 500 characters"));
            }
            if trimmed.is_empty() {
                None
            } else {
                Some(trimmed.to_string())
            }
        }
        Some(_) => return Err(bad("note must be a string")),
    };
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
    let id = parse_uuid(&id)?;
    let mut out = state
        .write(&op, "usage.override.delete", |conn| {
            Box::pin(async move { repo::delete_override(conn, &id, &key).await })
        })
        .await?;
    // Node: refresh push after commit, envelope {cleared, refresh}.
    out["refresh"] = crate::proxy::push_entitlement_refresh().await;
    Ok(Json(out))
}

/// POST /api/usage/refresh
pub async fn refresh(
    State(state): State<PlatformState>,
    ctx: Option<Extension<OperatorContext>>,
) -> HandlerResult {
    let op = require_roles(&ctx, &WRITE_ROLES)?;
    let out = repo::refresh_all(&state, &UsageIdentity::Operator(op)).await?;
    Ok(Json(out))
}

/// POST /api/usage/tenants/{id}/refresh
pub async fn tenant_refresh(
    State(state): State<PlatformState>,
    ctx: Option<Extension<OperatorContext>>,
    Path(id): Path<String>,
) -> HandlerResult {
    let op = require_roles(&ctx, &WRITE_ROLES)?;
    let id = parse_uuid(&id)?;
    let out = repo::refresh_tenant(&state, &id, &UsageIdentity::Operator(op)).await?;
    Ok(Json(out))
}
