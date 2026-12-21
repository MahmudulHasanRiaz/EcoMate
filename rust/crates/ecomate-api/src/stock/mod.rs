//! Inventory/physical routes. Route table in one place; handlers thin, SQL in repo.rs.

mod dto;
mod handlers;
mod repo;

use axum::{
    Router,
    routing::{delete, get, post},
};
use handlers::not_yet;

/// Node-identical route table for stock.
pub fn routes() -> Router {
    Router::new()
        // Inventory (27 routes in inventory.csv)
        .route("/api/inventory/low-stock", get(not_yet))
        .route("/api/inventory/replenishment", get(not_yet))
        .route("/api/inventory/logs", get(not_yet))
        .route("/api/inventory/transfers", get(not_yet))
        .route("/api/inventory/stock-overview", get(not_yet))
        .route("/api/inventory/product-lookup", get(not_yet))
        .route("/api/inventory/adjust", post(not_yet))
        .route("/api/inventory/bulk-adjust", post(not_yet))
        .route("/api/inventory/valuation", get(not_yet))
        .route("/api/inventory/valuation/managed", get(not_yet))
        .route("/api/inventory/ledger", get(not_yet))
        .route("/api/inventory/reports/fast-moving", get(not_yet))
        .route("/api/inventory/reports/dead-stock", get(not_yet))
        .route("/api/inventory/reports/aging", get(not_yet))
        .route("/api/inventory/transfer", post(not_yet))
        .route("/api/inventory/transfer-requests", get(not_yet))
        .route(
            "/api/inventory/transfer-requests/{id}/approve",
            post(not_yet),
        )
        .route(
            "/api/inventory/transfer-requests/{id}/reject",
            post(not_yet),
        )
        .route("/api/inventory/reconcile", post(not_yet))
        .route("/api/inventory/reconcile/apply", post(not_yet))
        .route("/api/inventory/reconcile/fix-all", post(not_yet))
        .route("/api/inventory/reconciliation/q8-settle", post(not_yet))
        .route("/api/inventory/physical", get(not_yet))
        .route("/api/inventory/physical/adjust", post(not_yet))
        .route("/api/inventory/physical/bulk-adjust", post(not_yet))
        .route("/api/inventory/physical/reservations", get(not_yet))
        .route("/api/inventory/physical/reservations/{id}", delete(not_yet))
}
