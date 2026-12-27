//! Thin plans handlers. currentVersion = versions[0] (Node parity).

use axum::Json;
use axum::extract::{Extension, Path, State};
use ecomate_core::error::HttpError;
use serde_json::{Value, json};
use uuid::Uuid;

use super::pricing::normalize_plan;
use super::repo;
use crate::error::{ApiError, HandlerResult};
use crate::operator::{OperatorContext, require_read};
use crate::state::PlatformState;

fn with_current(plan: Value) -> Value {
    let mut plan = normalize_plan(plan);
    let current = plan
        .get("versions")
        .and_then(Value::as_array)
        .and_then(|v| v.first().cloned())
        .unwrap_or(Value::Null);
    if let Value::Object(map) = &mut plan {
        let active = map
            .get("activeTenantCount")
            .and_then(Value::as_i64)
            .unwrap_or(0);
        map.insert("hasActiveTenants".to_string(), json!(active > 0));
        // Archived/inactive plan still carrying live tenants:
        // flag it so the console never presents it as safely
        // archivable/deletable or sellable.
        let archived = map.get("isActive").and_then(Value::as_bool) == Some(false);
        map.insert(
            "archivedWithActiveTenants".to_string(),
            json!(archived && active > 0),
        );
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
