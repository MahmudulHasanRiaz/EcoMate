//! Node `billing` routes (wave12 sweep): 6/6 platform-proxy legs
//! (validation exact, honest 501 naming the platform endpoint).
mod dto;
mod handlers;
mod repo;
use axum::{
    Router,
    routing::{get, post},
};
use handlers as h;
pub use handlers::BillingState;
pub fn routes(state: BillingState) -> Router {
    Router::new()
        .route("/api/billing/invoices", get(h::invoices))
        .route("/api/billing/invoices/{p1}", get(h::invoice))
        .route("/api/billing/invoices/{p1}/coupon", post(h::apply_coupon))
        .route("/api/billing/invoices/{p1}/pdf", get(h::invoice_pdf))
        .route("/api/billing/invoices/{p1}/proofs", post(h::submit_proof))
        .route("/api/billing/methods", get(h::methods))
        .with_state(state)
}
