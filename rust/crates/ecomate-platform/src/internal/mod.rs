//! Internal module. Node internal: 27 routes, all mounted.
//! Wave 22: the 24 former 501 mounts implemented (impersonation
//! dedupe, inbox bindings, payment methods, secret settings
//! proxies, auth-mail/SaaS relays, balances/top-ups, tenant
//! invoices/coupon/proof/PDF, media retention, entitlements).
//! Wave 28: auth-mail / SaaS SMTP / SaaS+tenant SMS provider
//! legs are real (settings mail/SMS transports, enc:v1 secret
//! decrypt, metered consume+refund). Remaining named conditional
//! 501 legs: secret decryption on the settings-proxy reads when
//! a stored secret is ciphertext. TOPUP coupon/proof/credit-note
//! paths credit via topup::credit_paid_topup in paid_effects.

mod balances_repo;
mod billing_repo;
mod domains;
pub(crate) mod dto;
mod handlers;
pub(crate) use handlers::guard;
mod handlers_a;
mod handlers_b;
mod paid;
mod pdf;
pub(crate) mod registry;
mod repo;
pub(crate) mod topup;
mod validate;
mod writes;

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
            post(handlers_a::impersonation_consumed),
        )
        .route(
            "/api/internal/inbox-bindings/claim",
            post(handlers_a::claim_binding),
        )
        .route(
            "/api/internal/inbox-bindings/release",
            post(handlers_a::release_binding),
        )
        .route(
            "/api/internal/inbox-bindings/resolve",
            get(handlers_a::resolve_binding),
        )
        .route(
            "/api/internal/payment-methods",
            get(handlers_a::payment_methods),
        )
        .route(
            "/api/internal/settings/mfa-policy",
            get(crate::settings::mfa::internal_mfa_policy),
        )
        .route(
            "/api/internal/settings/oauth",
            get(handlers_a::oauth_settings),
        )
        .route(
            "/api/internal/settings/shopify-oauth",
            get(handlers_a::shopify_oauth_settings),
        )
        .route(
            "/api/internal/settings/inbox-channel-apps",
            get(handlers_a::inbox_channel_apps),
        )
        .route(
            "/api/internal/settings/marketing-attribution-apps",
            get(handlers_a::marketing_attribution_apps),
        )
        .route(
            "/api/internal/auth-mail/send",
            post(handlers_b::auth_mail_send),
        )
        .route(
            "/api/internal/saas-smtp/send",
            post(handlers_b::saas_smtp_send),
        )
        .route(
            "/api/internal/saas-sms/send",
            post(handlers_b::saas_sms_send),
        )
        .route(
            "/api/internal/tenant-sms/send",
            post(handlers_b::tenant_sms_send),
        )
        .route(
            "/api/internal/email-balance",
            get(handlers_b::email_balance),
        )
        .route("/api/internal/sms-balance", get(handlers_b::sms_balance))
        .route(
            "/api/internal/sms-availability",
            get(handlers_b::sms_availability),
        )
        .route(
            "/api/internal/tenants/{id}/sms-topups",
            post(handlers_b::sms_topup),
        )
        .route(
            "/api/internal/tenants/{id}/email-topups",
            post(handlers_b::email_topup),
        )
        .route(
            "/api/internal/tenants/{id}/invoices",
            get(handlers_a::tenant_invoices),
        )
        .route(
            "/api/internal/tenants/{id}/invoices/{invoiceId}/coupon",
            post(handlers_a::apply_coupon),
        )
        .route(
            "/api/internal/tenants/{id}/invoices/{invoiceId}/pdf",
            get(handlers_a::invoice_pdf),
        )
        .route(
            "/api/internal/tenants/{id}/proofs",
            post(handlers_a::submit_proof),
        )
        .route(
            "/api/internal/tenants/{id}/media-retention",
            get(handlers_a::media_retention),
        )
        .route(
            "/api/internal/tenants/{id}/entitlements",
            get(handlers_a::entitlements),
        )
        .with_state(state)
}
