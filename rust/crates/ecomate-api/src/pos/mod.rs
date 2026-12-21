//! POS routes (12). Coverage: rust/HR-POS-COVERAGE.md.
//! Guards (feature/roles) enforced by guard lane.

mod dto;
mod handlers;
mod repo;

use axum::{
    Router,
    routing::{get, patch, post},
};
use handlers::{create_order, not_yet};

/// Node-identical route table (POS, 12 routes).
/// Order create validates exact-poisha maths; legs honest 501.
pub fn routes() -> Router {
    Router::new()
        .route("/api/pos/customers", get(not_yet))
        .route("/api/pos/customers/quick", post(not_yet))
        .route("/api/pos/orders", post(create_order))
        .route("/api/pos/orders/{id}", get(not_yet))
        .route("/api/pos/orders/validate-stock", post(not_yet))
        .route("/api/pos/products", get(not_yet))
        .route("/api/pos/products/{id}/availability", get(not_yet))
        .route("/api/pos/sessions", post(not_yet))
        .route("/api/pos/sessions/{id}/close", patch(not_yet))
        .route("/api/pos/sessions/{id}/orders", get(not_yet))
        .route("/api/pos/sessions/active", get(not_yet))
        .route("/api/pos/transfer-requests", post(not_yet))
}
