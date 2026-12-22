//! pricing module (46 routes). Wave 28 lane 2 implemented the
//! remaining 29 mounts (add-on writes/attach family, preview,
//! basket, commercial propose/approve/activate/preview, margin,
//! rate-card create, override/blocking writes, purchases);
//! basket fetch/remind are named conditional 501s after
//! validation/SQL (external fetch / mail seams). Margin
//! what-if/floor-check gates are READ_ROLES in Node (fixed).

// Pure rules golden-tested; SQL legs consume them next slice.
#[allow(dead_code)]
pub(crate) mod dto;
mod handlers;
mod handlers_write;
mod repo;
mod repo_commercial;
mod repo_margin;
mod repo_write;

use axum::Router;
use axum::routing::{delete, get, patch, post};

use crate::state::PlatformState;

/// pricing router (46 routes).
pub fn router(state: PlatformState) -> Router {
    Router::new()
        .route(
            "/api/add-ons",
            get(handlers::list_add_ons).post(handlers_write::create_add_on),
        )
        .route("/api/add-ons/{id}", patch(handlers_write::update_add_on))
        .route(
            "/api/add-ons/{id}/archive",
            post(handlers_write::archive_add_on),
        )
        .route(
            "/api/add-ons/{id}/attached-tenants",
            get(handlers::attached_tenants),
        )
        .route(
            "/api/add-ons/from-feature",
            post(handlers_write::add_on_from_feature),
        )
        .route(
            "/api/plans/{id}/versions/{versionId}/pricing-preview",
            get(handlers_write::pricing_preview),
        )
        .route("/api/pricing/basket", get(handlers_write::get_basket))
        .route(
            "/api/pricing/basket/fetch",
            post(handlers_write::fetch_basket),
        )
        .route(
            "/api/pricing/basket/record",
            post(handlers_write::record_basket),
        )
        .route(
            "/api/pricing/basket/remind",
            post(handlers_write::remind_basket),
        )
        .route(
            "/api/pricing/commercial-config",
            get(handlers::commercial_history).post(handlers_write::propose_config),
        )
        .route(
            "/api/pricing/commercial-config/{id}/activate",
            post(handlers_write::activate_config),
        )
        .route(
            "/api/pricing/commercial-config/{id}/approve",
            post(handlers_write::approve_config),
        )
        .route(
            "/api/pricing/commercial-config/{id}/cancel",
            post(handlers::commercial_cancel),
        )
        .route(
            "/api/pricing/commercial-config/{id}/preview",
            post(handlers_write::preview_config),
        )
        .route(
            "/api/pricing/commercial-config/{id}/reject",
            post(handlers::commercial_reject),
        )
        .route(
            "/api/pricing/commercial-config/{version}",
            get(handlers::commercial_by_version),
        )
        .route(
            "/api/pricing/commercial-config/effective",
            get(handlers::commercial_effective),
        )
        .route(
            "/api/pricing/commercial-config/frozen/plan-versions",
            get(handlers::commercial_frozen),
        )
        .route(
            "/api/pricing/margin/dashboard",
            get(handlers_write::margin_dashboard),
        )
        .route(
            "/api/pricing/margin/export",
            get(handlers_write::margin_export),
        )
        .route(
            "/api/pricing/margin/floor-check",
            post(handlers_write::margin_floor_check),
        )
        .route(
            "/api/pricing/margin/tenants/{id}",
            get(handlers_write::margin_tenant),
        )
        .route(
            "/api/pricing/margin/what-if",
            post(handlers_write::margin_what_if),
        )
        .route(
            "/api/pricing/rate-cards",
            get(handlers::rate_card_history).post(handlers_write::create_rate_card),
        )
        .route(
            "/api/pricing/rate-cards/{id}/publish",
            post(handlers::rate_card_publish),
        )
        .route(
            "/api/pricing/rate-cards/activate-due",
            post(handlers::rate_card_activate_due),
        )
        .route(
            "/api/pricing/rate-cards/effective",
            get(handlers::rate_card_effective),
        )
        .route(
            "/api/pricing/rate-cards/latest",
            get(handlers::rate_card_latest),
        )
        .route("/api/tenants/{id}/add-ons", get(handlers::list_attached))
        .route(
            "/api/tenants/{id}/add-ons/{addOnId}",
            delete(handlers_write::detach_add_on),
        )
        .route(
            "/api/tenants/{id}/add-ons/{addOnId}/attach",
            post(handlers_write::attach_add_on),
        )
        .route(
            "/api/tenants/{id}/add-ons/{addOnId}/confirm",
            post(handlers_write::confirm_add_on),
        )
        .route(
            "/api/tenants/{id}/add-ons/{addOnId}/pricing",
            patch(handlers_write::patch_attached_pricing),
        )
        .route(
            "/api/tenants/{id}/blocking-override",
            delete(handlers_write::delete_blocking_override)
                .get(handlers::get_blocking_override)
                .put(handlers_write::put_blocking_override),
        )
        .route(
            "/api/tenants/{id}/pricing-overrides",
            get(handlers::list_overrides).post(handlers_write::put_pricing_override),
        )
        .route(
            "/api/tenants/{id}/pricing-overrides/{key}",
            delete(handlers_write::delete_pricing_override),
        )
        .route(
            "/api/tenants/{id}/purchases",
            get(handlers::list_purchases).post(handlers_write::create_purchase),
        )
        .route(
            "/api/tenants/{id}/purchases/{purchaseId}/cancel",
            post(handlers_write::cancel_purchase),
        )
        .with_state(state)
}
