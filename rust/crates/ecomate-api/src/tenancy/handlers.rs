//! Thin tenancy handlers (Node tenant-resolve.controller.ts +
//! internal-registry.controller.ts).
use super::dto::*;
use crate::tenant_middleware::TenantRegistry;
use axum::Json;
use axum::extract::{Query, State};
use ecomate_db::DbPool;
use ecomate_domain::tenancy::{HostResolution, TenantDomainConfig, resolve_tenant_host};
use serde::Deserialize;
use serde_json::json;
use std::sync::Arc;

#[derive(Clone)]
pub struct TenancyState {
    pub db: Arc<DbPool>,
    /// Same registry snapshot the tenant middleware resolves from.
    pub registry: TenantRegistry,
}

#[derive(Debug, Default, Deserialize)]
pub struct ResolveQuery {
    pub host: Option<String>,
}

fn storefront_enabled(features: &Option<Vec<String>>) -> bool {
    match features {
        None => false,
        Some(f) => f.iter().any(|x| x == "*" || x == "storefront"),
    }
}

/// Node resolve: host -> tenant (base-domain slug) / custom
/// (registry host) / 404 'Unknown host' (platform + malformed).
/// Gap: domain TenantDomainConfig has no primaryHealthy/
/// fallbackDomain yet, so effectiveCanonicalHost = canonicalHost
/// (Node only diverges during a primary-domain outage).
pub async fn resolve(
    State(s): State<TenancyState>,
    Query(q): Query<ResolveQuery>,
) -> HandlerResult {
    let host = q.host.as_deref().unwrap_or("").trim().to_string();
    if host.is_empty() {
        return Err(ApiError::bad("host is required"));
    }
    let snap = s.registry.snapshot();
    let config = snap
        .domain_config
        .clone()
        .unwrap_or_else(|| TenantDomainConfig::from_primary(""));
    match resolve_tenant_host(&host, &config) {
        HostResolution::Tenant {
            slug,
            canonical_host,
            is_alias,
            ..
        } => {
            let tenant = snap
                .by_slug
                .get(&slug)
                .ok_or_else(|| ApiError::not_found("Unknown host"))?;
            Ok(Json(json!({
                "kind": "tenant",
                "tenantId": tenant.id,
                "slug": tenant.slug,
                "tenantName": tenant.name,
                "canonicalHost": canonical_host,
                "effectiveCanonicalHost": canonical_host,
                "isAlias": is_alias,
                "storefrontEnabled": storefront_enabled(&tenant.features),
            })))
        }
        HostResolution::Custom { host: custom } => {
            let tenant = snap
                .by_host
                .get(&custom)
                .ok_or_else(|| ApiError::not_found("Unknown host"))?;
            let normalised = custom;
            let is_redirect = tenant.redirect_hosts.contains(&normalised);
            let canonical_host = if is_redirect {
                tenant
                    .main_host
                    .clone()
                    .unwrap_or_else(|| normalised.clone())
            } else {
                normalised.clone()
            };
            Ok(Json(json!({
                "kind": "custom",
                "tenantId": tenant.id,
                "slug": tenant.slug,
                "tenantName": tenant.name,
                "canonicalHost": canonical_host,
                "effectiveCanonicalHost": canonical_host,
                "isAlias": is_redirect,
                "isRedirect": is_redirect,
                "redirectHost": if is_redirect { json!(canonical_host) } else { json!(null) },
                "redirectStatus": if is_redirect { json!(308) } else { json!(null) },
                "mainHost": tenant.main_host,
                "storefrontEnabled": storefront_enabled(&tenant.features),
            })))
        }
        HostResolution::Platform { .. } | HostResolution::Unknown { .. } => {
            Err(ApiError::not_found("Unknown host"))
        }
    }
}

/// Node refresh: TenantRegistrySyncService.refreshNow() +
/// registry domain-config report. No sync seam in state:
/// honest 501 (platform caller is best-effort; 60s poll in Node
/// has no Rust counterpart wired here yet).
pub async fn refresh(State(_s): State<TenancyState>) -> HandlerResult {
    Err(ApiError::not_implemented(
        "not yet ported (wave13: tenancy registry refresh — TenantRegistrySyncService seam not in state)",
    ))
}
