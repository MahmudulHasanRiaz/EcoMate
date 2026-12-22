//! Thin cache-purge handlers (Node cache-purge.service.ts).
use super::dto::*;
use super::repo;
use crate::tenant_middleware::TenantContext;
use axum::Json;
use axum::extract::{Extension, State};
use ecomate_core::error::HttpError;
use ecomate_db::{AccessMode, DbPool, TxOptions, with_tenant};
use serde_json::json;
use std::sync::Arc;
use uuid::Uuid;

#[derive(Clone)]
pub struct CachePurgeState {
    pub db: Arc<DbPool>,
}

fn tenant(ctx: &Option<Extension<TenantContext>>) -> Result<Uuid, ApiError> {
    ctx.as_ref()
        .and_then(|Extension(c)| c.tenant_id.parse().ok())
        .ok_or_else(|| ApiError(HttpError::forbidden("Tenant context required")))
}

/// Node getCacheVersion: SystemSetting `cache_version` or null.
/// Public route, but the value is tenant-scoped (host-resolved
/// tenant context upstream; Node throws without one in prod).
pub async fn get_cache_version(
    State(s): State<CachePurgeState>,
    ctx: Option<Extension<TenantContext>>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    let version = with_tenant(
        &s.db,
        t,
        TxOptions {
            access_mode: AccessMode::ReadOnly,
            ..Default::default()
        },
        |conn| Box::pin(async move { repo::setting_value(conn, t, "cache_version").await }),
    )
    .await?;
    Ok(Json(json!({ "version": version })))
}

/// Node purgeAll layers (backend CacheService.clearAll, Cloudflare
/// purge_everything, storefront /api/revalidate, version bump) have
/// no seam in this state: honest 501 after tenant validation,
/// never a fake per-layer success and never a lone version bump.
pub async fn purge_all(
    State(_s): State<CachePurgeState>,
    ctx: Option<Extension<TenantContext>>,
) -> HandlerResult {
    let _t = tenant(&ctx)?;
    Err(ApiError::not_implemented(
        "not yet ported (wave13: cache-purge purgeAll — cache/Cloudflare/storefront seams not in state)",
    ))
}
