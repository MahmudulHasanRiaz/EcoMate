//! Thin handler (Node search.service.ts search()).
use super::dto::*;
use super::repo;
use crate::tenant_middleware::TenantContext;
use axum::Json;
use axum::extract::{Extension, Query, State};
use ecomate_core::error::HttpError;
use ecomate_db::{AccessMode, DbPool, TxOptions, with_tenant};
use serde_json::json;
use std::sync::Arc;
use uuid::Uuid;

#[derive(Clone)]
pub struct SearchState {
    pub db: Arc<DbPool>,
}

fn tenant(ctx: &Option<Extension<TenantContext>>) -> Result<Uuid, ApiError> {
    ctx.as_ref()
        .and_then(|Extension(c)| c.tenant_id.parse().ok())
        .ok_or_else(|| ApiError(HttpError::forbidden("Tenant context required")))
}

/// ValidationPipe first, then sanitize; sanitized < 2 chars is a
/// 200 with empty branches (Node service), not a 400. The three
/// branches run in one read-only tenant tx (Node: three concurrent
/// withTenant reads; same rows, one snapshot). A branch SQL error
/// propagates as 500, as on Node's Drizzle leg (safeFetch
/// isolation exists only on the legacy Prisma leg).
pub async fn search(
    State(s): State<SearchState>,
    ctx: Option<Extension<TenantContext>>,
    Query(query): Query<SearchQuery>,
) -> HandlerResult {
    let validated = validate(&query)?;
    let sanitized = sanitize(&validated.q);
    if sanitized.encode_utf16().count() < 2 {
        return Ok(Json(json!({"orders": [], "products": [], "customers": []})));
    }
    let t = tenant(&ctx)?;
    let limit = validated.limit;
    let ro = TxOptions {
        access_mode: AccessMode::ReadOnly,
        ..Default::default()
    };
    let (orders, products, customers) = with_tenant(&s.db, t, ro, |conn| {
        Box::pin(async move {
            let orders = repo::orders(conn, t, &sanitized, limit).await?;
            let products = repo::products(conn, t, &sanitized, limit).await?;
            let customers = repo::customers(conn, t, &sanitized, limit).await?;
            Ok::<_, ApiError>((orders, products, customers))
        })
    })
    .await?;
    Ok(Json(json!({
        "orders": orders,
        "products": products,
        "customers": customers,
    })))
}
