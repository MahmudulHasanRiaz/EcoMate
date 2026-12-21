//! Pricing (46) + billing (34) saas-api routes, Node-identical
//! table from inventory routes.csv (main 69d487c). Coverage:
//! rust/BILLING-COVERAGE.md. Guards enforced by guard lane.

mod dto;
mod handlers;
mod repo;

use axum::{
    Router,
    routing::{delete, get, patch, post},
};
use handlers::not_yet;

/// All 80 pricing+billing routes registered; DB legs honest 501
/// until SQL parity lands (pure rules in ecomate-domain::billing).
#[allow(dead_code)]
pub fn routes() -> Router {
    Router::new()
        .route("/api/add-ons", get(not_yet).post(not_yet))
        .route("/api/add-ons/{id}", patch(not_yet))
        .route("/api/add-ons/{id}/archive", post(not_yet))
        .route("/api/add-ons/{id}/attached-tenants", get(not_yet))
        .route("/api/add-ons/from-feature", post(not_yet))
        .route("/api/billing/coupons", get(not_yet).post(not_yet))
        .route("/api/billing/coupons/{id}", patch(not_yet))
        .route("/api/billing/credit-notes", get(not_yet).post(not_yet))
        .route("/api/billing/enforcement/deposits", get(not_yet))
        .route(
            "/api/billing/enforcement/deposits/{id}/review",
            post(not_yet),
        )
        .route(
            "/api/billing/enforcement/invoices/{invoiceId}/offers",
            post(not_yet),
        )
        .route(
            "/api/billing/enforcement/offers",
            get(not_yet).post(not_yet),
        )
        .route("/api/billing/enforcement/postpaid/{tenantId}", get(not_yet))
        .route("/api/billing/enforcement/postpaid/grant", post(not_yet))
        .route("/api/billing/enforcement/postpaid/revoke", post(not_yet))
        .route("/api/billing/enforcement/refunds", get(not_yet))
        .route(
            "/api/billing/enforcement/refunds/{id}/review",
            post(not_yet),
        )
        .route(
            "/api/billing/enforcement/trusted-postpaid/{tenantId}",
            get(not_yet),
        )
        .route(
            "/api/billing/enforcement/trusted-postpaid/disable",
            post(not_yet),
        )
        .route(
            "/api/billing/enforcement/trusted-postpaid/enable",
            post(not_yet),
        )
        .route("/api/billing/invoices", get(not_yet).post(not_yet))
        .route("/api/billing/invoices/{id}", get(not_yet))
        .route("/api/billing/invoices/{id}/breakdown", get(not_yet))
        .route("/api/billing/invoices/{id}/pdf", get(not_yet))
        .route("/api/billing/methods", get(not_yet).post(not_yet))
        .route("/api/billing/methods/{id}", delete(not_yet).patch(not_yet))
        .route("/api/billing/payments", get(not_yet))
        .route("/api/billing/proofs", get(not_yet))
        .route("/api/billing/proofs/{id}", get(not_yet))
        .route("/api/billing/proofs/{id}/approve", post(not_yet))
        .route("/api/billing/proofs/{id}/reject", post(not_yet))
        .route("/api/billing/subscriptions", get(not_yet))
        .route("/api/billing/summary", get(not_yet))
        .route(
            "/api/plans/{id}/versions/{versionId}/pricing-preview",
            get(not_yet),
        )
        .route("/api/pricing/basket", get(not_yet))
        .route("/api/pricing/basket/fetch", post(not_yet))
        .route("/api/pricing/basket/record", post(not_yet))
        .route("/api/pricing/basket/remind", post(not_yet))
        .route("/api/pricing/commercial-config", get(not_yet).post(not_yet))
        .route(
            "/api/pricing/commercial-config/{id}/activate",
            post(not_yet),
        )
        .route("/api/pricing/commercial-config/{id}/approve", post(not_yet))
        .route("/api/pricing/commercial-config/{id}/cancel", post(not_yet))
        .route("/api/pricing/commercial-config/{id}/preview", post(not_yet))
        .route("/api/pricing/commercial-config/{id}/reject", post(not_yet))
        .route("/api/pricing/commercial-config/{version}", get(not_yet))
        .route("/api/pricing/commercial-config/effective", get(not_yet))
        .route(
            "/api/pricing/commercial-config/frozen/plan-versions",
            get(not_yet),
        )
        .route("/api/pricing/margin/dashboard", get(not_yet))
        .route("/api/pricing/margin/export", get(not_yet))
        .route("/api/pricing/margin/floor-check", post(not_yet))
        .route("/api/pricing/margin/tenants/{id}", get(not_yet))
        .route("/api/pricing/margin/what-if", post(not_yet))
        .route("/api/pricing/rate-cards", get(not_yet).post(not_yet))
        .route("/api/pricing/rate-cards/{id}/publish", post(not_yet))
        .route("/api/pricing/rate-cards/activate-due", post(not_yet))
        .route("/api/pricing/rate-cards/effective", get(not_yet))
        .route("/api/pricing/rate-cards/latest", get(not_yet))
        .route("/api/tenants/{id}/add-ons", get(not_yet))
        .route("/api/tenants/{id}/add-ons/{addOnId}", delete(not_yet))
        .route("/api/tenants/{id}/add-ons/{addOnId}/attach", post(not_yet))
        .route("/api/tenants/{id}/add-ons/{addOnId}/confirm", post(not_yet))
        .route(
            "/api/tenants/{id}/add-ons/{addOnId}/pricing",
            patch(not_yet),
        )
        .route(
            "/api/tenants/{id}/blocking-override",
            delete(not_yet).get(not_yet).put(not_yet),
        )
        .route(
            "/api/tenants/{id}/pricing-overrides",
            get(not_yet).post(not_yet),
        )
        .route("/api/tenants/{id}/pricing-overrides/{key}", delete(not_yet))
        .route("/api/tenants/{id}/purchases", get(not_yet).post(not_yet))
        .route(
            "/api/tenants/{id}/purchases/{purchaseId}/cancel",
            post(not_yet),
        )
}
