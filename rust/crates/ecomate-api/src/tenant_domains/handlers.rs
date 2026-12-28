//! Thin tenant-domain handlers (Node tenant-domains
//! .controller.ts/.service.ts proxy legs).
use super::dto::*;
use super::repo;
use crate::guard::{AuthUser, UserRole};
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
    user: Option<Extension<AuthUser>>,
    Json(body): Json<AddDomainBody>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    let (host, purpose) = validate_add(&body)?;
    // Phase 5: website-scoped domain add is Owner/Admin only.
    let website_id = match &body.website_id {
        Some(raw) => {
            match user.as_ref().map(|Extension(u)| u.role) {
                Some(UserRole::Superadmin | UserRole::Admin) => {}
                _ => {
                    return Err(ApiError::forbidden(
                        "Only the owner or an admin may manage EcoMate Website domains",
                    ));
                }
            }
            Some(parse_uuid_param(raw)?)
        }
        None => None,
    };
    // Node JSON.stringify drops undefined purpose.
    let mut payload = match purpose {
        Some(p) => json!({"host": host, "purpose": p}),
        None => json!({"host": host}),
    };
    if let Some(wid) = website_id {
        payload["websiteId"] = json!(wid);
    }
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
