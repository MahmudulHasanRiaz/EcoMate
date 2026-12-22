//! Subscriptions/billing module (34 routes). Wave 8 lane C:
//! 21 ported (summary, methods CRUD, proofs list/detail,
//! invoices list/detail/breakdown, payments, subscriptions,
//! credit-notes list, coupons CRUD, enforcement reads).
//! Honest 501 (money-effect legs): proof approve/reject,
//! invoice create/PDF, credit-note create, enforcement writes
//! (grant/revoke/trusted enable/disable/offers create+apply,
//! refund/deposit review). See BILLING-COVERAGE.md.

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
        .route("/api/billing/summary", get(handlers::summary))
        .route(
            "/api/billing/methods",
            get(handlers::list_methods).post(handlers::create_method),
        )
        .route(
            "/api/billing/methods/{id}",
            patch(handlers::update_method).delete(handlers::delete_method),
        )
        .route("/api/billing/proofs", get(handlers::list_proofs))
        .route("/api/billing/proofs/{id}", get(handlers::proof_detail))
        .route(
            "/api/billing/proofs/{id}/approve",
            post(handlers::proof_review_np),
        )
        .route(
            "/api/billing/proofs/{id}/reject",
            post(handlers::proof_review_np),
        )
        .route(
            "/api/billing/invoices",
            get(handlers::list_invoices).post(handlers::write_np),
        )
        .route("/api/billing/invoices/{id}", get(handlers::invoice_detail))
        .route(
            "/api/billing/invoices/{id}/breakdown",
            get(handlers::invoice_breakdown),
        )
        .route("/api/billing/invoices/{id}/pdf", get(handlers::read_np))
        .route("/api/billing/payments", get(handlers::list_payments))
        .route(
            "/api/billing/credit-notes",
            get(handlers::list_credit_notes).post(handlers::write_np),
        )
        .route(
            "/api/billing/coupons",
            get(handlers::list_coupons).post(handlers::create_coupon),
        )
        .route("/api/billing/coupons/{id}", patch(handlers::update_coupon))
        .route(
            "/api/billing/enforcement/postpaid/{tenantId}",
            get(handlers::list_grants),
        )
        .route(
            "/api/billing/enforcement/postpaid/grant",
            post(handlers::write_np),
        )
        .route(
            "/api/billing/enforcement/postpaid/revoke",
            post(handlers::write_np),
        )
        .route(
            "/api/billing/enforcement/trusted-postpaid/{tenantId}",
            get(handlers::trusted_status),
        )
        .route(
            "/api/billing/enforcement/trusted-postpaid/enable",
            post(handlers::write_np),
        )
        .route(
            "/api/billing/enforcement/trusted-postpaid/disable",
            post(handlers::write_np),
        )
        .route(
            "/api/billing/enforcement/offers",
            get(handlers::list_offers).post(handlers::write_np),
        )
        .route(
            "/api/billing/enforcement/invoices/{invoiceId}/offers",
            post(handlers::write_np),
        )
        .route(
            "/api/billing/enforcement/refunds",
            get(handlers::list_refunds),
        )
        .route(
            "/api/billing/enforcement/refunds/{id}/review",
            post(handlers::write_np),
        )
        .route(
            "/api/billing/enforcement/deposits",
            get(handlers::list_deposits),
        )
        .route(
            "/api/billing/enforcement/deposits/{id}/review",
            post(handlers::write_np),
        )
        .with_state(state)
}
