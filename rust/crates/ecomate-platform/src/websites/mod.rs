//! Multiple EcoMate Website — Phase 5 lifecycle + billing.
//! Dark behind WEBSITE_LIFECYCLE_ENABLED (default off): create /
//! disable / enable / delete-request / make-default / downgrade
//! survivor choice / billing quantity sync, plus console config
//! (sanity cap, grace, charge switch, extra add-on slug; price
//! itself is Boss input on the add-on row, never hardcoded).

pub(crate) mod config;
mod handlers;
pub(crate) mod repo;
mod template_releases;

use axum::Router;
use axum::routing::{delete, get, post};

use crate::state::PlatformState;

pub fn router(state: PlatformState) -> Router {
    Router::new()
        .route(
            "/api/website-lifecycle/config",
            get(handlers::get_config).put(handlers::put_config),
        )
        .route(
            "/api/template-releases",
            get(template_releases::list_releases),
        )
        .route(
            "/api/template-releases/publish",
            post(template_releases::publish_release),
        )
        .route(
            "/api/template-releases/deprecate",
            post(template_releases::deprecate_release),
        )
        .route(
            "/api/internal/tenants/{tenantId}/template-releases",
            get(template_releases::internal_published),
        )
        .route(
            "/api/internal/tenants/{tenantId}/websites",
            post(handlers::create),
        )
        .route(
            "/api/internal/tenants/{tenantId}/websites/entitlement",
            get(handlers::entitlement),
        )
        .route(
            "/api/internal/tenants/{tenantId}/websites/billing-sync",
            post(handlers::billing_sync),
        )
        .route(
            "/api/internal/tenants/{tenantId}/websites/choose-survivors",
            post(handlers::choose_survivors),
        )
        .route(
            "/api/internal/tenants/{tenantId}/websites/{websiteId}/template-sync",
            post(handlers::template_sync),
        )
        .route(
            "/api/internal/tenants/{tenantId}/websites/{websiteId}/disable",
            post(handlers::disable),
        )
        .route(
            "/api/internal/tenants/{tenantId}/websites/{websiteId}/enable",
            post(handlers::enable),
        )
        .route(
            "/api/internal/tenants/{tenantId}/websites/{websiteId}/default",
            post(handlers::make_default),
        )
        .route(
            "/api/internal/tenants/{tenantId}/websites/{websiteId}",
            delete(handlers::delete),
        )
        .with_state(state)
}
