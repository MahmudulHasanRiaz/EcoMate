//! Thin handlers (Node sales-channel.controller.ts +
//! source-platforms.service.ts listAll/listByCapability).
use super::dto::*;
use super::repo;
use crate::tenant_middleware::TenantContext;
use axum::Json;
use axum::extract::{Extension, Query, State};
use ecomate_core::error::HttpError;
use ecomate_db::{AccessMode, DbPool, TxOptions, with_tenant};
use serde::Deserialize;
use serde_json::{Value, json};
use std::sync::Arc;
use uuid::Uuid;

#[derive(Clone)]
pub struct SalesChannelState {
    pub db: Arc<DbPool>,
}

fn tenant(ctx: &Option<Extension<TenantContext>>) -> Result<Uuid, ApiError> {
    ctx.as_ref()
        .and_then(|Extension(c)| c.tenant_id.parse().ok())
        .ok_or_else(|| ApiError(HttpError::forbidden("Tenant context required")))
}
fn ro() -> TxOptions {
    TxOptions {
        access_mode: AccessMode::ReadOnly,
        ..Default::default()
    }
}

/// Node options(): CHANNEL_LABELS insertion order (WEBSITE first,
/// not MANUAL_CHANNEL_ORDER) + ACQUISITION_VALUES order.
pub async fn options() -> Json<Value> {
    Json(json!({
        "channels": [
            {"value": "WEBSITE", "label": "Website"},
            {"value": "MESSAGING", "label": "Messaging"},
            {"value": "PHONE_CALL", "label": "Phone Call"},
            {"value": "POS", "label": "POS"},
        ],
        "acquisitionTypes": [
            {"value": "PAID", "label": "Paid"},
            {"value": "ORGANIC", "label": "Organic"},
            {"value": "UNKNOWN", "label": "Unknown"},
        ],
    }))
}

#[derive(Debug, Default, Deserialize)]
pub struct SourcesQuery {
    pub capability: Option<String>,
}

/// Node sources(): ensureDefaults() (insert-only seed) runs before
/// every list read; empty/absent capability = listAll, any other
/// string (unvalidated in Node) filters by array containment.
pub async fn sources(
    State(s): State<SalesChannelState>,
    ctx: Option<Extension<TenantContext>>,
    Query(q): Query<SourcesQuery>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    with_tenant(&s.db, t, TxOptions::default(), |conn| {
        Box::pin(async move { repo::ensure_defaults(conn).await })
    })
    .await?;
    let capability = q.capability.filter(|c| !c.is_empty());
    let rows = with_tenant(&s.db, t, ro(), |conn| {
        Box::pin(async move { repo::list(conn, capability.as_deref()).await })
    })
    .await?;
    Ok(Json(Value::Array(rows)))
}
