//! pricing module (wave 5 lane C sweep). Router = route table.
//! Node routes: 46 (inventory routes.csv, main 69d487c).
//! Role gates from Node controllers; DB legs honest 501 unless
//! noted in SAAS-SWEEP-COVERAGE.md. Never fake a response.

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
            get(handlers::read_np).post(handlers::write_np),
        )
        .route("/api/add-ons/{id}", patch(handlers::write_np))
        .route("/api/add-ons/{id}/archive", post(handlers::write_np))
        .route("/api/add-ons/{id}/attached-tenants", get(handlers::read_np))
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
            get(handlers::read_np).post(handlers::super_np),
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
            post(handlers::super_np),
        )
        .route(
            "/api/pricing/commercial-config/{id}/preview",
            post(handlers::super_np),
        )
        .route(
            "/api/pricing/commercial-config/{id}/reject",
            post(handlers::super_np),
        )
        .route(
            "/api/pricing/commercial-config/{version}",
            get(handlers::read_np),
        )
        .route(
            "/api/pricing/commercial-config/effective",
            get(handlers::read_np),
        )
        .route(
            "/api/pricing/commercial-config/frozen/plan-versions",
            get(handlers::read_np),
        )
        .route("/api/pricing/margin/dashboard", get(handlers::read_np))
        .route("/api/pricing/margin/export", get(handlers::read_np))
        .route("/api/pricing/margin/floor-check", post(handlers::write_np))
        .route("/api/pricing/margin/tenants/{id}", get(handlers::read_np))
        .route("/api/pricing/margin/what-if", post(handlers::write_np))
        .route(
            "/api/pricing/rate-cards",
            get(handlers::read_np).post(handlers::super_np),
        )
        .route(
            "/api/pricing/rate-cards/{id}/publish",
            post(handlers::super_np),
        )
        .route(
            "/api/pricing/rate-cards/activate-due",
            post(handlers::super_np),
        )
        .route("/api/pricing/rate-cards/effective", get(handlers::read_np))
        .route("/api/pricing/rate-cards/latest", get(handlers::read_np))
        .route("/api/tenants/{id}/add-ons", get(handlers::read_np))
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
                .get(handlers::read_np)
                .put(handlers::write_np),
        )
        .route(
            "/api/tenants/{id}/pricing-overrides",
            get(handlers::read_np).post(handlers::write_np),
        )
        .route(
            "/api/tenants/{id}/pricing-overrides/{key}",
            delete(handlers::write_np),
        )
        .route(
            "/api/tenants/{id}/purchases",
            get(handlers::read_np).post(handlers::write_np),
        )
        .route(
            "/api/tenants/{id}/purchases/{purchaseId}/cancel",
            post(handlers::write_np),
        )
        .with_state(state)
}
