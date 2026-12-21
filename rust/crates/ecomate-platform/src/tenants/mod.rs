//! Tenants module (Batch 5 lane A). Router = route table.
//! Node: apps/platform-api/src/tenants (28 routes incl. public lookup).
//!
//! PORTED: GET /api/tenants, GET /api/tenants/summary,
//!   GET /api/tenants/:id (domains/planVersion/subscription/_count;
//!   invoices/provisioningJobs/externalStoreBindings includes next).
//! REGISTERED 501: create, lifecycle (delete/restore/purge/cancel/
//!   status/extend-trial/change-plan/impersonate/reset-owner-password/
//!   repair-owner/provisioning-retry/media-retention), export family,
//!   domains sub-routes, external-stores unbind, public host lookup.

pub(crate) mod dto;
mod handlers;
mod repo;

use axum::Router;
use axum::routing::{delete, get, patch, post};

use crate::state::PlatformState;

/// Tenants router.
pub fn router(state: PlatformState) -> Router {
    Router::new()
        .route(
            "/api/tenants",
            get(handlers::list_tenants).post(handlers::not_ported),
        )
        .route("/api/tenants/summary", get(handlers::summary))
        .route(
            "/api/tenants/{id}",
            get(handlers::detail_tenant).delete(handlers::not_ported),
        )
        .route("/api/tenants/{id}/export", get(handlers::not_ported))
        .route("/api/tenants/{id}/exports", post(handlers::not_ported))
        .route(
            "/api/tenants/{id}/exports/{jobId}",
            get(handlers::not_ported),
        )
        .route(
            "/api/tenants/{id}/exports/{jobId}/download",
            get(handlers::not_ported),
        )
        .route("/api/tenants/{id}/restore", post(handlers::not_ported))
        .route("/api/tenants/{id}/impersonate", post(handlers::not_ported))
        .route(
            "/api/tenants/{id}/reset-owner-password",
            post(handlers::not_ported),
        )
        .route("/api/tenants/{id}/purge", post(handlers::not_ported))
        .route(
            "/api/tenants/{id}/provisioning/retry",
            post(handlers::not_ported),
        )
        .route("/api/tenants/{id}/repair-owner", post(handlers::not_ported))
        .route("/api/tenants/{id}/status", patch(handlers::not_ported))
        .route(
            "/api/tenants/{id}/media-retention",
            patch(handlers::not_ported),
        )
        .route("/api/tenants/{id}/extend-trial", post(handlers::not_ported))
        .route("/api/tenants/{id}/change-plan", post(handlers::not_ported))
        .route("/api/tenants/{id}/cancel", post(handlers::not_ported))
        .route(
            "/api/tenants/{id}/domains",
            get(handlers::not_ported).post(handlers::not_ported),
        )
        .route(
            "/api/tenants/{id}/domains/{domainId}",
            delete(handlers::not_ported),
        )
        .route(
            "/api/tenants/{id}/domains/{domainId}/verify",
            post(handlers::not_ported),
        )
        .route(
            "/api/tenants/{id}/domains/{domainId}/main",
            post(handlers::not_ported),
        )
        .route(
            "/api/tenants/{id}/domains/{domainId}/redirect",
            patch(handlers::not_ported),
        )
        .route(
            "/api/tenants/{id}/external-stores/{storeId}/unbind",
            post(handlers::not_ported),
        )
        .route("/api/public/tenants/{id}/host", get(handlers::not_ported))
        .with_state(state)
}
