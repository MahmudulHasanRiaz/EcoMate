//! pricing module (46 routes). Wave 8 lane C ported 17:
//! add-ons list/attached/listAttached, overrides list, blocking
//! get, purchases list, rate-cards latest/effective/history/
//! publish/activate-due, commercial-config effective/by-version/
//! history/frozen/cancel/reject. Rest honest 501 (cascade,
//! basket, margin, attach family, override writes). Margin
//! what-if/floor-check gates are READ_ROLES in Node (fixed).

// Pure rules golden-tested; SQL legs consume them next slice.
#[allow(dead_code)]
pub(crate) mod dto;
mod handlers;
mod repo;

use axum::Router;
use axum::routing::{delete, get, patch, post};

use crate::state::PlatformState;

/// pricing router (46 routes).
pub fn router(state: PlatformState) -> Router {
    Router::new()
        .route(
            "/api/add-ons",
            get(handlers::list_add_ons).post(handlers::write_np),
        )
        .route("/api/add-ons/{id}", patch(handlers::write_np))
        .route("/api/add-ons/{id}/archive", post(handlers::write_np))
        .route(
            "/api/add-ons/{id}/attached-tenants",
            get(handlers::attached_tenants),
        )
        .route("/api/add-ons/from-feature", post(handlers::write_np))
        .route(
            "/api/plans/{id}/versions/{versionId}/pricing-preview",
            get(handlers::read_np),
        )
        .route("/api/pricing/basket", get(handlers::read_np))
        .route("/api/pricing/basket/fetch", post(handlers::super_np))
        .route("/api/pricing/basket/record", post(handlers::super_np))
        .route("/api/pricing/basket/remind", post(handlers::super_np))
        .route(
            "/api/pricing/commercial-config",
            get(handlers::commercial_history).post(handlers::super_np),
        )
        .route(
            "/api/pricing/commercial-config/{id}/activate",
            post(handlers::super_np),
        )
        .route(
            "/api/pricing/commercial-config/{id}/approve",
            post(handlers::super_np),
        )
        .route(
            "/api/pricing/commercial-config/{id}/cancel",
            post(handlers::commercial_cancel),
        )
        .route(
            "/api/pricing/commercial-config/{id}/preview",
            post(handlers::super_np),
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
        .route("/api/pricing/margin/dashboard", get(handlers::read_np))
        .route("/api/pricing/margin/export", get(handlers::read_np))
        .route("/api/pricing/margin/floor-check", post(handlers::read_np))
        .route("/api/pricing/margin/tenants/{id}", get(handlers::read_np))
        .route("/api/pricing/margin/what-if", post(handlers::read_np))
        .route(
            "/api/pricing/rate-cards",
            get(handlers::rate_card_history).post(handlers::super_np),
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
            delete(handlers::write_np),
        )
        .route(
            "/api/tenants/{id}/add-ons/{addOnId}/attach",
            post(handlers::write_np),
        )
        .route(
            "/api/tenants/{id}/add-ons/{addOnId}/confirm",
            post(handlers::write_np),
        )
        .route(
            "/api/tenants/{id}/add-ons/{addOnId}/pricing",
            patch(handlers::write_np),
        )
        .route(
            "/api/tenants/{id}/blocking-override",
            delete(handlers::write_np)
                .get(handlers::get_blocking_override)
                .put(handlers::write_np),
        )
        .route(
            "/api/tenants/{id}/pricing-overrides",
            get(handlers::list_overrides).post(handlers::write_np),
        )
        .route(
            "/api/tenants/{id}/pricing-overrides/{key}",
            delete(handlers::write_np),
        )
        .route(
            "/api/tenants/{id}/purchases",
            get(handlers::list_purchases).post(handlers::write_np),
        )
        .route(
            "/api/tenants/{id}/purchases/{purchaseId}/cancel",
            post(handlers::write_np),
        )
        .with_state(state)
}
