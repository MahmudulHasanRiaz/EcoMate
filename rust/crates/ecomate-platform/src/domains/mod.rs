//! domains module. Router = route table (Node routes: 13).
//! All mounts implemented (wave 28 lane 1): config GET/PATCH,
//! console tenant list + recheck, internal tenant domains
//! (list/add/recheck/main/redirect/remove), domain-probe,
//! domain-redirect, tls/allow. Role gates preserved exactly;
//! edge routes carry Node edge auth (see handlers.rs).

pub(crate) mod config;
mod dns;
pub(crate) mod dto;
mod handlers;
mod repo;

use axum::Router;
use axum::routing::{delete, get, patch, post};

use crate::state::PlatformState;

/// domains router (13 routes).
pub fn router(state: PlatformState) -> Router {
    Router::new()
        .route(
            "/api/domains/config",
            get(handlers::get_config).patch(handlers::patch_config),
        )
        .route("/api/domains/tenants", get(handlers::list_tenants))
        .route(
            "/api/domains/tenants/{id}/recheck",
            post(handlers::admin_recheck),
        )
        .route("/api/internal/domain-probe", get(handlers::domain_probe))
        .route(
            "/api/internal/domain-redirect",
            get(handlers::domain_redirect),
        )
        .route(
            "/api/internal/tenants/{tenantId}/domains",
            get(handlers::internal_list).post(handlers::internal_add),
        )
        .route(
            "/api/internal/tenants/{tenantId}/websites",
            get(handlers::internal_websites),
        )
        .route(
            "/api/internal/tenants/{tenantId}/domains/{domainId}",
            delete(handlers::internal_remove),
        )
        .route(
            "/api/internal/tenants/{tenantId}/domains/{domainId}/main",
            post(handlers::internal_set_main),
        )
        .route(
            "/api/internal/tenants/{tenantId}/domains/{domainId}/recheck",
            post(handlers::internal_recheck),
        )
        .route(
            "/api/internal/tenants/{tenantId}/domains/{domainId}/redirect",
            patch(handlers::internal_set_redirect),
        )
        .route("/api/internal/tls/allow", get(handlers::tls_allow))
        .with_state(state)
}
