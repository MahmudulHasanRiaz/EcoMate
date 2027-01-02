//! Tenants module. Router = route table (Node
//! apps/platform-api/src/tenants, 28 routes incl. public lookup).
//!
//! PORTED: list/summary/detail + all 25 wave-22 mounts (create,
//! soft-delete, export family, restore, impersonate,
//! reset-owner-password, purge, provisioning retry, repair-owner,
//! status, media-retention, extend-trial, change-plan, cancel,
//! domains CRUD/verify/main/redirect, external-store unbind,
//! public host). Named conditional 501 seams (fail before writes,
//! never fake): metered change-plan
//! close-out preparation, export encryption when
//! APP_ENCRYPTION_KEY is configured, status mail transport
//! (best-effort in Node), free email/SMS starter grants
//! (best-effort in Node).

mod config;
mod dns;
pub(crate) mod dto;
mod export;
mod external;
mod handlers;
mod handlers_domains;
mod handlers_export;
mod handlers_provisioning;
mod handlers_write;
mod provisioning;
pub(crate) mod provisioning_legs;
pub(crate) mod pure;
mod repo;
mod repo_delete;
mod repo_domains;
mod repo_invoice;
mod repo_lifecycle;
mod repo_money;

use axum::Router;
use axum::routing::{delete, get, patch, post};

use crate::state::PlatformState;

/// Tenants router.
pub fn router(state: PlatformState) -> Router {
    Router::new()
        .route(
            "/api/tenants",
            get(handlers::list_tenants).post(handlers_write::create_tenant),
        )
        .route("/api/tenants/summary", get(handlers::summary))
        .route(
            "/api/tenants/owner-identity",
            get(handlers_write::owner_identity),
        )
        .route(
            "/api/tenants/{id}",
            get(handlers::detail_tenant).delete(handlers_write::soft_delete),
        )
        .route(
            "/api/tenants/{id}/export",
            get(handlers_export::export_tenant),
        )
        .route(
            "/api/tenants/{id}/exports",
            post(handlers_export::start_export),
        )
        .route(
            "/api/tenants/{id}/exports/{jobId}",
            get(handlers_export::export_progress),
        )
        .route(
            "/api/tenants/{id}/exports/{jobId}/download",
            get(handlers_export::download_export),
        )
        .route("/api/tenants/{id}/restore", post(handlers_write::restore))
        .route(
            "/api/tenants/{id}/impersonate",
            post(handlers_write::impersonate),
        )
        .route(
            "/api/tenants/{id}/reset-owner-password",
            post(handlers_write::reset_owner_password),
        )
        .route(
            "/api/tenants/{id}/owner-email",
            patch(handlers_write::correct_owner_email),
        )
        .route("/api/tenants/{id}/purge", post(handlers_write::purge))
        .route(
            "/api/tenants/{id}/provisioning/retry",
            post(handlers_provisioning::retry_provisioning),
        )
        .route(
            "/api/tenants/{id}/repair-owner",
            post(handlers_provisioning::repair_owner),
        )
        .route(
            "/api/tenants/{id}/status",
            patch(handlers_write::update_status),
        )
        .route(
            "/api/tenants/{id}/media-retention",
            patch(handlers_write::update_media_retention),
        )
        .route(
            "/api/tenants/{id}/extend-trial",
            post(handlers_write::extend_trial),
        )
        .route(
            "/api/tenants/{id}/comp-activate",
            post(handlers_write::comp_activate),
        )
        .route(
            "/api/tenants/{id}/change-plan",
            post(handlers_write::change_plan),
        )
        .route("/api/tenants/{id}/cancel", post(handlers_write::cancel))
        .route(
            "/api/tenants/{id}/domains",
            get(handlers_domains::list_domains).post(handlers_domains::add_domain),
        )
        .route(
            "/api/tenants/{id}/domains/{domainId}",
            delete(handlers_domains::remove_domain),
        )
        .route(
            "/api/tenants/{id}/domains/{domainId}/verify",
            post(handlers_domains::verify_domain),
        )
        .route(
            "/api/tenants/{id}/domains/{domainId}/main",
            post(handlers_domains::set_main),
        )
        .route(
            "/api/tenants/{id}/domains/{domainId}/redirect",
            patch(handlers_domains::set_redirect),
        )
        .route(
            "/api/tenants/{id}/external-stores/{storeId}/unbind",
            post(handlers_write::force_unbind),
        )
        .route(
            "/api/public/tenants/{id}/host",
            get(handlers_write::public_host),
        )
        .with_state(state)
}
