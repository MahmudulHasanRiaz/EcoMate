//! POS routes (12). Coverage: rust/HR-POS-COVERAGE.md.
mod dto;
mod handlers;
mod repo;
mod sale;

use axum::{
    Router,
    routing::{get, patch, post},
};
use handlers as h;
pub use handlers::PosState;

pub fn routes(state: PosState) -> Router {
    Router::new()
        .route("/api/pos/customers", get(h::customer_find))
        .route("/api/pos/customers/quick", post(h::customer_quick))
        .route("/api/pos/orders", post(h::order_create))
        .route("/api/pos/orders/validate-stock", post(h::validate_stock))
        .route("/api/pos/orders/{id}", get(h::order_get))
        .route("/api/pos/products", get(h::products_list))
        .route(
            "/api/pos/products/{id}/availability",
            get(h::product_availability),
        )
        .route("/api/pos/sessions", post(h::session_open))
        .route("/api/pos/sessions/active", get(h::session_active))
        .route("/api/pos/sessions/{id}/close", patch(h::session_close))
        .route("/api/pos/sessions/{id}/orders", get(h::session_orders))
        .route("/api/pos/transfer-requests", post(h::transfer_create))
        .with_state(state)
}
