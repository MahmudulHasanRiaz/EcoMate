//! Settings module (Batch 5 lane A). Node settings: 33 routes.
//! PORTED (provisional shape): GET /api/settings (stored non-secret
//! sections), GET /api/settings/retention.
//! REGISTERED 501: all PATCH writes, smtp/sms test, secret-section
//! GETs (oauth/shopify/inbox/marketing/saas-smtp/saas-sms/
//! sms-gateway/ad-tracking), public branding/landing/oauth.

pub(crate) mod dto;
mod handlers;
pub(crate) mod repo;

use axum::Router;
use axum::routing::{get, patch, post};

use crate::state::PlatformState;

/// Settings router.
pub fn router(state: PlatformState) -> Router {
    Router::new()
        .route("/api/settings", get(handlers::get_settings))
        .route(
            "/api/settings/retention",
            get(handlers::get_retention).patch(handlers::not_ported),
        )
        .route("/api/settings/smtp", patch(handlers::not_ported))
        .route("/api/settings/smtp/test", post(handlers::not_ported))
        .route("/api/settings/trial", patch(handlers::not_ported))
        .route("/api/settings/billing", patch(handlers::not_ported))
        .route("/api/settings/tax", patch(handlers::not_ported))
        .route("/api/settings/branding", patch(handlers::not_ported))
        .route("/api/settings/maintenance", patch(handlers::not_ported))
        .route("/api/settings/landing", patch(handlers::not_ported))
        .route(
            "/api/settings/organization-limit",
            patch(handlers::not_ported),
        )
        .route(
            "/api/settings/saas-smtp",
            get(handlers::not_ported).patch(handlers::not_ported),
        )
        .route(
            "/api/settings/sms-gateway",
            get(handlers::not_ported).patch(handlers::not_ported),
        )
        .route(
            "/api/settings/sms-gateway/balance",
            get(handlers::not_ported),
        )
        .route("/api/settings/sms-gateway/test", post(handlers::not_ported))
        .route(
            "/api/settings/oauth",
            get(handlers::not_ported).patch(handlers::not_ported),
        )
        .route(
            "/api/settings/shopify-oauth",
            get(handlers::not_ported).patch(handlers::not_ported),
        )
        .route(
            "/api/settings/inbox-channel-apps",
            get(handlers::not_ported).patch(handlers::not_ported),
        )
        .route(
            "/api/settings/marketing-attribution-apps",
            get(handlers::not_ported).patch(handlers::not_ported),
        )
        .route(
            "/api/settings/saas-sms",
            get(handlers::not_ported).patch(handlers::not_ported),
        )
        .route("/api/settings/ad-tracking", get(handlers::not_ported))
        .route(
            "/api/settings/ad-tracking/{platform}",
            patch(handlers::not_ported),
        )
        .route("/api/public/branding", get(handlers::not_ported))
        .route("/api/public/landing-settings", get(handlers::not_ported))
        .route("/api/public/oauth-providers", get(handlers::not_ported))
        .with_state(state)
}
