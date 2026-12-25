//! Settings module (wave 21 lane B2). Node: settings.controller
//! (31 mounts) + public-branding.controller (3) + GET /api/settings
//! and GET retention. All implemented: section PATCH writes with
//! Node merge/validation, secret sections encrypted at rest
//! (enc:v1 AES-256-GCM) and returned as presence flags only,
//! smtp/sms test sends, sms balance, ad-tracking, public
//! branding/landing/oauth-providers. Reads are per-request from
//! PlatformSetting (Node caches at boot; views are identical).

mod apps;
pub(crate) mod dto;
mod handlers;
pub(crate) mod mail;
pub(crate) mod mfa;
pub(crate) mod repo;
pub(crate) mod secret;
pub(crate) mod sms;
mod update;
mod update_apps;
pub(crate) mod value;

use axum::Router;
use axum::routing::{get, patch, post};

use crate::state::PlatformState;

/// Settings router.
pub fn router(state: PlatformState) -> Router {
    Router::new()
        .route("/api/settings", get(handlers::get_settings))
        .route(
            "/api/settings/mfa-policy",
            get(mfa::get_mfa_policy).patch(mfa::patch_mfa_policy),
        )
        .route(
            "/api/settings/retention",
            get(handlers::get_retention).patch(handlers::patch_retention),
        )
        .route("/api/settings/smtp", patch(handlers::patch_smtp))
        .route("/api/settings/smtp/test", post(handlers::test_smtp))
        .route("/api/settings/trial", patch(handlers::patch_trial))
        .route("/api/settings/billing", patch(handlers::patch_billing))
        .route("/api/settings/tax", patch(handlers::patch_tax))
        .route("/api/settings/branding", patch(handlers::patch_branding))
        .route(
            "/api/settings/maintenance",
            patch(handlers::patch_maintenance),
        )
        .route("/api/settings/landing", patch(handlers::patch_landing))
        .route(
            "/api/settings/organization-limit",
            patch(handlers::patch_org_limit),
        )
        .route(
            "/api/settings/saas-smtp",
            get(handlers::get_saas_smtp).patch(handlers::patch_saas_smtp),
        )
        .route(
            "/api/settings/sms-gateway",
            get(handlers::get_sms_gateway).patch(handlers::patch_sms_gateway),
        )
        .route(
            "/api/settings/sms-gateway/balance",
            get(handlers::get_sms_balance),
        )
        .route(
            "/api/settings/sms-gateway/test",
            post(handlers::test_sms_gateway),
        )
        .route(
            "/api/settings/oauth",
            get(handlers::get_oauth).patch(handlers::patch_oauth),
        )
        .route(
            "/api/settings/shopify-oauth",
            get(handlers::get_shopify_oauth).patch(handlers::patch_shopify_oauth),
        )
        .route(
            "/api/settings/inbox-channel-apps",
            get(handlers::get_inbox_apps).patch(handlers::patch_inbox_apps),
        )
        .route(
            "/api/settings/marketing-attribution-apps",
            get(handlers::get_marketing_apps).patch(handlers::patch_marketing_apps),
        )
        .route(
            "/api/settings/saas-sms",
            get(handlers::get_saas_sms).patch(handlers::patch_saas_sms),
        )
        .route("/api/settings/ad-tracking", get(handlers::get_ad_tracking))
        .route(
            "/api/settings/ad-tracking/{platform}",
            patch(handlers::patch_ad_tracking),
        )
        .route("/api/public/branding", get(handlers::public_branding))
        .route(
            "/api/public/landing-settings",
            get(handlers::public_landing),
        )
        .route(
            "/api/public/oauth-providers",
            get(handlers::public_oauth_providers),
        )
        .with_state(state)
}
