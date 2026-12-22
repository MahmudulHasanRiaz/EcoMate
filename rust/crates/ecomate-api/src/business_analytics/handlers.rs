//! BA handler shell: state, tenant extraction, honest-501 stubs.
//! Guards (Roles superadmin/admin/employee + RequiresFeature
//! admin_analytics + view_analytics[/view_financial_summary]) run in
//! the guard layer; route table in mod.rs records each requirement.
//! Cache read-through (analytics: keys, 60s/15min TTL) is not bound
//! here — responses compute fresh, never stale-wrong (same seam as
//! the analytics module).
use std::sync::Arc;

use axum::Json;
use axum::extract::Extension;
use ecomate_core::error::HttpError;
use ecomate_db::{AccessMode, DbPool, TxOptions};
use serde_json::Value;
use uuid::Uuid;

use super::dto::{ApiError, HandlerResult};
use crate::tenant_middleware::TenantContext;

#[derive(Clone)]
pub struct BusinessAnalyticsState {
    pub db: Arc<DbPool>,
}

pub fn tenant_uuid(ctx: &Option<Extension<TenantContext>>) -> Result<Uuid, ApiError> {
    ctx.as_ref()
        .and_then(|Extension(c)| c.tenant_id.parse::<Uuid>().ok())
        .ok_or_else(|| ApiError(HttpError::forbidden("Tenant context required")))
}

pub fn read_opts() -> TxOptions {
    TxOptions {
        access_mode: AccessMode::ReadOnly,
        ..TxOptions::default()
    }
}

/// POST /api/internal/analytics-rollups/backfill — rollup engine absent.
pub async fn rollup_backfill_stub() -> HandlerResult {
    Err(ApiError::not_ported(
        "analytics rollup engine (rollups/ backfill writer) absent",
    ))
}
/// GET /api/internal/analytics-rollups/coverage — rollup engine absent.
pub async fn rollup_coverage_stub() -> HandlerResult {
    Err(ApiError::not_ported(
        "analytics rollup engine (rollups/ coverage read) absent",
    ))
}

pub fn respond(data: Value, meta: Value) -> HandlerResult {
    Ok(Json(serde_json::json!({"data": data, "meta": meta})))
}
