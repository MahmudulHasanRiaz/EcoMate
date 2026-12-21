//! Subscriptions/billing module (Batch 5 lane A).
//! Node billing module: 34 routes. PORTED: GET subscriptions.
//! REGISTERED 501: summary, methods CRUD, proofs, invoices,
//! payments, credit-notes, coupons, enforcement family.

mod dto;
mod handlers;
mod repo;

use axum::Router;
use axum::routing::{get, patch, post};

use crate::state::PlatformState;

/// Subscriptions/billing router.
pub fn router(state: PlatformState) -> Router {
    Router::new()
        .route(
            "/api/billing/subscriptions",
            get(handlers::list_subscriptions),
        )
        .route("/api/billing/summary", get(handlers::not_ported))
        .route(
            "/api/billing/methods",
            get(handlers::not_ported).post(handlers::not_ported),
        )
        .route(
            "/api/billing/methods/{id}",
            patch(handlers::not_ported).delete(handlers::not_ported),
        )
        .route("/api/billing/proofs", get(handlers::not_ported))
        .route("/api/billing/proofs/{id}", get(handlers::not_ported))
        .route(
            "/api/billing/proofs/{id}/approve",
            post(handlers::not_ported),
        )
        .route(
            "/api/billing/proofs/{id}/reject",
            post(handlers::not_ported),
        )
        .route(
            "/api/billing/invoices",
            get(handlers::not_ported).post(handlers::not_ported),
        )
        .route("/api/billing/invoices/{id}", get(handlers::not_ported))
        .route(
            "/api/billing/invoices/{id}/breakdown",
            get(handlers::not_ported),
        )
        .route("/api/billing/invoices/{id}/pdf", get(handlers::not_ported))
        .route("/api/billing/payments", get(handlers::not_ported))
        .route(
            "/api/billing/credit-notes",
            get(handlers::not_ported).post(handlers::not_ported),
        )
        .route(
            "/api/billing/coupons",
            get(handlers::not_ported).post(handlers::not_ported),
        )
        .route("/api/billing/coupons/{id}", patch(handlers::not_ported))
        .route(
            "/api/billing/enforcement/postpaid/{tenantId}",
            get(handlers::not_ported),
        )
        .route(
            "/api/billing/enforcement/postpaid/grant",
            post(handlers::not_ported),
        )
        .route(
            "/api/billing/enforcement/postpaid/revoke",
            post(handlers::not_ported),
        )
        .route(
            "/api/billing/enforcement/trusted-postpaid/{tenantId}",
            get(handlers::not_ported),
        )
        .route(
            "/api/billing/enforcement/trusted-postpaid/enable",
            post(handlers::not_ported),
        )
        .route(
            "/api/billing/enforcement/trusted-postpaid/disable",
            post(handlers::not_ported),
        )
        .route(
            "/api/billing/enforcement/offers",
            get(handlers::not_ported).post(handlers::not_ported),
        )
        .route(
            "/api/billing/enforcement/invoices/{invoiceId}/offers",
            post(handlers::not_ported),
        )
        .route(
            "/api/billing/enforcement/refunds",
            get(handlers::not_ported),
        )
        .route(
            "/api/billing/enforcement/refunds/{id}/review",
            post(handlers::not_ported),
        )
        .route(
            "/api/billing/enforcement/deposits",
            get(handlers::not_ported),
        )
        .route(
            "/api/billing/enforcement/deposits/{id}/review",
            post(handlers::not_ported),
        )
        .with_state(state)
}
