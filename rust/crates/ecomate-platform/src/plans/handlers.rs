//! Thin plans handlers. currentVersion = versions[0] (Node parity).

use axum::Json;
use axum::extract::{Extension, Path, State};
use ecomate_core::error::HttpError;
use serde_json::{Value, json};
use uuid::Uuid;

use super::repo;
use crate::error::{ApiError, HandlerResult};
use crate::operator::{OperatorContext, require_read};
use crate::state::PlatformState;

fn with_current(mut plan: Value) -> Value {
    let current = plan
        .get("versions")
        .and_then(Value::as_array)
        .and_then(|v| v.first().cloned())
        .unwrap_or(Value::Null);
    if let Value::Object(map) = &mut plan {
        map.insert("currentVersion".to_string(), current);
    }
    plan
}

/// GET /api/plans (READ_ROLES)
pub async fn list_plans(
    State(state): State<PlatformState>,
    ctx: Option<Extension<OperatorContext>>,
) -> HandlerResult {
    let op = require_read(&ctx)?;
    let plans = state
        .read(&op, "plans.list", |conn| {
            Box::pin(async move { repo::list_plans(conn).await })
        })
        .await?;
    Ok(Json(json!(
        plans.into_iter().map(with_current).collect::<Vec<_>>()
    )))
}

/// GET /api/plans/:id (READ_ROLES)
pub async fn detail_plan(
    State(state): State<PlatformState>,
    ctx: Option<Extension<OperatorContext>>,
    Path(id): Path<String>,
) -> HandlerResult {
    let op = require_read(&ctx)?;
    let id = id.parse::<Uuid>().map_err(|_| {
        ApiError(HttpError::bad_request(
            "Validation failed (uuid is expected)",
        ))
    })?;
    let plan = state
        .read(&op, "plans.detail", |conn| {
            Box::pin(async move { repo::detail_plan(conn, id).await })
        })
        .await?
        .ok_or_else(|| ApiError::not_found("Plan"))?;
    Ok(Json(with_current(plan)))
}

/// Registered honest 501 (plan writes: pricing/feature validation).
pub async fn not_ported() -> HandlerResult {
    Err(ApiError::not_ported("This plans operation"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn current_version_is_first() {
        let p = with_current(json!({"id":"1","versions":[{"version":3},{"version":2}]}));
        assert_eq!(p["currentVersion"]["version"], 3);
        let p = with_current(json!({"id":"1","versions":[]}));
        assert_eq!(p["currentVersion"], Value::Null);
    }
}
