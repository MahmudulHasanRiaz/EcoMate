//! Per-tenant feature toggle handlers: READ_ROLES read,
//! WRITE_ROLES write, both inside the audit-mandatory platform
//! tx (purpose names the tenant + key so the audit trail shows
//! exactly what was toggled).

use axum::Json;
use axum::extract::{Extension, Path, State};
use ecomate_core::error::HttpError;
use serde_json::Value;

use super::dto::{PutBody, parse_put};
use super::repo;
use crate::error::{ApiError, HandlerResult};
use crate::operator::{OperatorContext, WRITE_ROLES, require_read, require_roles};
use crate::state::PlatformState;

fn parse_id(raw: &str) -> Result<String, ApiError> {
    // Node ParseUUIDPipe parity with the tenants module.
    raw.parse::<uuid::Uuid>()
        .map(|id| id.to_string())
        .map_err(|_| {
            ApiError(HttpError::bad_request(
                "Validation failed (uuid is expected)",
            ))
        })
}

/// GET /api/tenants/{id}/features (READ_ROLES): every catalogue
/// feature with source, override state and effective on/off.
pub async fn get_tenant_features(
    State(state): State<PlatformState>,
    ctx: Option<Extension<OperatorContext>>,
    Path(id): Path<String>,
) -> HandlerResult {
    let op = require_read(&ctx)?;
    let id = parse_id(&id)?;
    let out = state
        .read(&op, "tenants.features.read", |conn| {
            Box::pin(async move { repo::state(conn, &id).await })
        })
        .await?;
    Ok(Json(out))
}

/// PUT /api/tenants/{id}/features (WRITE_ROLES): single toggle
/// `{key, enabled}` (`enabled: null` clears) or full replace
/// `{enabled: [...], disabled: [...]}`. Returns the fresh
/// state so the console renders server truth, not optimism.
pub async fn put_tenant_features(
    State(state): State<PlatformState>,
    ctx: Option<Extension<OperatorContext>>,
    Path(id): Path<String>,
    Json(body): Json<Value>,
) -> HandlerResult {
    let op = require_roles(&ctx, &WRITE_ROLES)?;
    let id = parse_id(&id)?;
    let put = parse_put(&body)?;
    let detail = match &put {
        PutBody::Single { key, enabled } => format!(
            "key={key} enabled={}",
            match enabled {
                Some(true) => "true",
                Some(false) => "false",
                None => "clear",
            }
        ),
        PutBody::Replace(overrides) => format!(
            "replace enabled={} disabled={}",
            overrides.enabled.join(","),
            overrides.disabled.join(",")
        ),
    };
    let mut out = state
        .write_audited(
            &op,
            "tenants.features.write",
            crate::audit::record::AuditEvent::tenant(id.clone(), "Tenant", id.clone())
                .with_after(serde_json::json!({ "detail": detail })),
            |conn| {
            Box::pin(async move { repo::put(conn, &id, &put).await })
        })
        .await?;
    // Best-effort immediate convergence (registry poll fallback).
    out["refresh"] = crate::proxy::push_entitlement_refresh().await;
    Ok(Json(out))
}
