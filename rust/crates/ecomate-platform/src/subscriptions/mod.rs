//! Subscriptions/billing module (34 routes). Wave 8 lane C:
//! 21 ported (summary, methods CRUD, proofs list/detail,
//! invoices list/detail/breakdown, payments, subscriptions,
//! credit-notes list, coupons CRUD, enforcement reads).
//! Wave 14: proof approve/reject, credit-note create,
//! grant/revoke, refund/deposit review implemented
//! (repo_money.rs).
//! Wave 18: invoice create/PDF, trusted enable/disable,
//! offers create+apply implemented (repo_invoice.rs,
//! repo_offers.rs, pdf.rs). No honest 501 left in this
//! module (TOPUP credit legs wired via internal::topup).
//! BILLING-COVERAGE.md.

mod dto;
mod handlers;
mod handlers_wave18;
mod pdf;
mod repo;
mod repo_invoice;
mod repo_money;
mod repo_offers;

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
            post(handlers::approve_proof),
        )
        .route(
            "/api/billing/proofs/{id}/reject",
            post(handlers::reject_proof),
        )
        .route(
            "/api/billing/invoices",
            get(handlers::list_invoices).post(handlers_wave18::create_invoice),
        )
        .route(
            "/api/billing/invoices/{id}",
            get(handlers::invoice_detail).delete(handlers_wave18::delete_invoice),
        )
        .route(
            "/api/billing/invoices/{id}/record-payment",
            post(handlers_wave18::record_payment),
        )
        .route(
            "/api/billing/invoices/{id}/payments",
            post(handlers_wave18::record_payment),
        )
        .route(
            "/api/billing/invoices/{id}/void",
            post(handlers_wave18::void_invoice),
        )
        .route(
            "/api/billing/invoices/{id}/breakdown",
            get(handlers::invoice_breakdown),
        )
        .route(
            "/api/billing/invoices/{id}/pdf",
            get(handlers_wave18::invoice_pdf),
        )
        .route("/api/billing/payments", get(handlers::list_payments))
        .route(
            "/api/billing/credit-notes",
            get(handlers::list_credit_notes).post(handlers::create_credit_note),
        )
        .route(
            "/api/billing/coupons",
            get(handlers::list_coupons).post(handlers::create_coupon),
        )
        .route(
            "/api/billing/coupons/{id}",
            patch(handlers::update_coupon).delete(handlers::delete_coupon),
        )
        .route(
            "/api/billing/enforcement/postpaid/{tenantId}",
            get(handlers::list_grants),
        )
        .route(
            "/api/billing/enforcement/postpaid/grant",
            post(handlers::grant_postpaid),
        )
        .route(
            "/api/billing/enforcement/postpaid/revoke",
            post(handlers::revoke_postpaid),
        )
        .route(
            "/api/billing/enforcement/trusted-postpaid/{tenantId}",
            get(handlers::trusted_status),
        )
        .route(
            "/api/billing/enforcement/trusted-postpaid/enable",
            post(handlers_wave18::enable_trusted),
        )
        .route(
            "/api/billing/enforcement/trusted-postpaid/disable",
            post(handlers_wave18::disable_trusted),
        )
        .route(
            "/api/billing/enforcement/offers",
            get(handlers::list_offers).post(handlers_wave18::create_offer),
        )
        .route(
            "/api/billing/enforcement/invoices/{invoiceId}/offers",
            post(handlers_wave18::apply_offer),
        )
        .route(
            "/api/billing/enforcement/refunds",
            get(handlers::list_refunds),
        )
        .route(
            "/api/billing/enforcement/refunds/{id}/review",
            post(handlers::review_refund),
        )
        .route(
            "/api/billing/enforcement/deposits",
            get(handlers::list_deposits),
        )
        .route(
            "/api/billing/enforcement/deposits/{id}/review",
            post(handlers::review_deposit),
        )
        .with_state(state)
}
