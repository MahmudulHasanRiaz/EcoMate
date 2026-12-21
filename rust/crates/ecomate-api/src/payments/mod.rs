//! Payments + gateways routes. Route table in one place; handlers thin, SQL in repo.rs.

mod dto;
mod handlers;
mod repo;

use axum::{
    Router,
    routing::{get, post, put},
};
use handlers::not_yet;

/// Node-identical route table for payments.
pub fn routes() -> Router {
    Router::new()
        // Payments (4) + bKash/PipraPay (5)
        .route("/api/payments", get(not_yet))
        .route("/api/payments/settings", get(not_yet))
        .route("/api/payments/{orderId}", post(not_yet))
        .route("/api/payments/{id}/verify", put(not_yet))
        .route("/api/payments/bkash/create", post(not_yet))
        .route("/api/payments/bkash/callback", get(not_yet))
        .route("/api/payments/piprapay/create", post(not_yet))
        .route("/api/payments/piprapay/return", get(not_yet))
        .route("/api/payments/piprapay/webhook", post(not_yet))
        // Gateways (22; duplicate GET /:code in Node — winner unverified,
        // registered once here, see STOCK-PAYMENTS-ROUTES.md)
        .route("/api/gateways", get(not_yet).post(not_yet))
        .route("/api/gateways/admin", get(not_yet))
        .route("/api/gateways/options", get(not_yet))
        .route("/api/gateways/options/{type}", put(not_yet))
        .route("/api/gateways/payment-form", get(not_yet))
        .route("/api/gateways/bank-accounts", get(not_yet).post(not_yet))
        .route(
            "/api/gateways/bank-accounts/{id}",
            put(not_yet).delete(not_yet),
        )
        .route("/api/gateways/product-overrides/{productId}", get(not_yet))
        .route(
            "/api/gateways/product-overrides/{productId}/{type}",
            put(not_yet).delete(not_yet),
        )
        .route("/api/gateways/combo-overrides/{comboId}", get(not_yet))
        .route(
            "/api/gateways/combo-overrides/{comboId}/{type}",
            put(not_yet).delete(not_yet),
        )
        .route("/api/gateways/{code}", get(not_yet).put(not_yet))
}
