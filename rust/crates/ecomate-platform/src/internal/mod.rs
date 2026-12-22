//! Internal module (Batch 5 lane A). Node internal: 27 routes.
//! PORTED: GET tenants/registry (computation complete: blockedAreas/
//! quotaState/trustedPostpaid/effectivePricing/limits/domains),
//! GET tenants/resolve-host, GET settings/organization-limit.
//! REGISTERED 501: impersonations, inbox-bindings, payment-methods,
//! settings secret proxies, auth-mail/saas-smtp/saas-sms/tenant-sms,
//! sms/email balance+topups, tenant invoices/proofs/entitlements/
//! media-retention.

mod domains;
mod dto;
mod handlers;
pub(crate) mod registry;
mod repo;

use axum::Router;
use axum::routing::{get, post};

use crate::state::PlatformState;

/// Internal router.
pub fn router(state: PlatformState) -> Router {
    Router::new()
        .route("/api/internal/tenants/registry", get(handlers::registry))
        .route(
            "/api/internal/tenants/resolve-host",
            get(handlers::resolve_host),
        )
        .route(
            "/api/internal/settings/organization-limit",
            get(handlers::organization_limit),
        )
        .route(
            "/api/internal/impersonations/consumed",
            post(handlers::not_ported),
        )
        .route(
            "/api/internal/inbox-bindings/claim",
            post(handlers::not_ported),
        )
        .route(
            "/api/internal/inbox-bindings/release",
            post(handlers::not_ported),
        )
        .route(
            "/api/internal/inbox-bindings/resolve",
            get(handlers::not_ported),
        )
        .route("/api/internal/payment-methods", get(handlers::not_ported))
        .route("/api/internal/settings/oauth", get(handlers::not_ported))
        .route(
            "/api/internal/settings/shopify-oauth",
            get(handlers::not_ported),
        )
        .route(
            "/api/internal/settings/inbox-channel-apps",
            get(handlers::not_ported),
        )
        .route(
            "/api/internal/settings/marketing-attribution-apps",
            get(handlers::not_ported),
        )
        .route("/api/internal/auth-mail/send", post(handlers::not_ported))
        .route("/api/internal/saas-smtp/send", post(handlers::not_ported))
        .route("/api/internal/saas-sms/send", post(handlers::not_ported))
        .route("/api/internal/tenant-sms/send", post(handlers::not_ported))
        .route("/api/internal/email-balance", get(handlers::not_ported))
        .route("/api/internal/sms-balance", get(handlers::not_ported))
        .route("/api/internal/sms-availability", get(handlers::not_ported))
        .route(
            "/api/internal/tenants/{id}/sms-topups",
            post(handlers::not_ported),
        )
        .route(
            "/api/internal/tenants/{id}/email-topups",
            post(handlers::not_ported),
        )
        .route(
            "/api/internal/tenants/{id}/invoices",
            get(handlers::not_ported),
        )
        .route(
            "/api/internal/tenants/{id}/invoices/{invoiceId}/coupon",
            post(handlers::not_ported),
        )
        .route(
            "/api/internal/tenants/{id}/invoices/{invoiceId}/pdf",
            get(handlers::not_ported),
        )
        .route(
            "/api/internal/tenants/{id}/proofs",
            post(handlers::not_ported),
        )
        .route(
            "/api/internal/tenants/{id}/media-retention",
            get(handlers::not_ported),
        )
        .route(
            "/api/internal/tenants/{id}/entitlements",
            get(handlers::not_ported),
        )
        .with_state(state)
}
