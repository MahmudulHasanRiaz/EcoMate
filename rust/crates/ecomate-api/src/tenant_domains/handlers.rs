//! Thin tenant-domain handlers (Node tenant-domains
//! .controller.ts/.service.ts proxy legs).
use super::dto::*;
use super::repo;
use crate::tenant_middleware::TenantContext;
use axum::Json;
use axum::extract::{Extension, Path, State};
use ecomate_core::error::HttpError;
use ecomate_db::DbPool;
use serde_json::json;
use std::sync::Arc;
use uuid::Uuid;

#[derive(Clone)]
pub struct TenantDomainsState {
    pub db: Arc<DbPool>,
}

fn tenant(ctx: &Option<Extension<TenantContext>>) -> Result<Uuid, ApiError> {
    ctx.as_ref()
        .and_then(|Extension(c)| c.tenant_id.parse().ok())
        .ok_or_else(|| ApiError(HttpError::forbidden("Tenant context required")))
}

pub async fn list(
    State(_s): State<TenantDomainsState>,
    ctx: Option<Extension<TenantContext>>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    Ok(Json(
        repo::platform_fetch(t, "", reqwest::Method::GET, None).await?,
    ))
}

pub async fn add(
    State(_s): State<TenantDomainsState>,
    ctx: Option<Extension<TenantContext>>,
    Json(body): Json<AddDomainBody>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    let (host, purpose) = validate_add(&body)?;
    // Node JSON.stringify drops undefined purpose.
    let payload = match purpose {
        Some(p) => json!({"host": host, "purpose": p}),
        None => json!({"host": host}),
    };
    Ok(Json(
        repo::platform_fetch(t, "", reqwest::Method::POST, Some(payload)).await?,
    ))
}

pub async fn set_main(
    State(_s): State<TenantDomainsState>,
    ctx: Option<Extension<TenantContext>>,
    Path(p1): Path<String>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    let id = parse_uuid_param(&p1)?;
    Ok(Json(
        repo::platform_fetch(t, &format!("/{id}/main"), reqwest::Method::POST, None).await?,
    ))
}

pub async fn set_redirect(
    State(_s): State<TenantDomainsState>,
    ctx: Option<Extension<TenantContext>>,
    Path(p1): Path<String>,
    Json(body): Json<SetRedirectBody>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    let id = parse_uuid_param(&p1)?;
    let enabled = body
        .enabled
        .ok_or_else(|| ApiError::bad("enabled must be a boolean value"))?;
    Ok(Json(
        repo::platform_fetch(
            t,
            &format!("/{id}/redirect"),
            reqwest::Method::PATCH,
            Some(json!({"enabled": enabled})),
        )
        .await?,
    ))
}

pub async fn recheck(
    State(_s): State<TenantDomainsState>,
    ctx: Option<Extension<TenantContext>>,
    Path(p1): Path<String>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    let id = parse_uuid_param(&p1)?;
    Ok(Json(
        repo::platform_fetch(t, &format!("/{id}/recheck"), reqwest::Method::POST, None).await?,
    ))
}

pub async fn remove(
    State(_s): State<TenantDomainsState>,
    ctx: Option<Extension<TenantContext>>,
    Path(p1): Path<String>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    let id = parse_uuid_param(&p1)?;
    Ok(Json(
        repo::platform_fetch(t, &format!("/{id}"), reqwest::Method::DELETE, None).await?,
    ))
}
