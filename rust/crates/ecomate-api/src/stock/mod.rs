//! Inventory/physical routes (27). Node: inventory.controller.ts +
//! physical-inventory.controller.ts. 23 implemented; the 4
//! reconciliation routes are 501 (finder/apply/fix-all/q8 services
//! are a separate module, outside this lane's evidence) with
//! controller-edge validation preserved.

mod dto;
mod handlers;
mod handlers_lookup;
mod handlers_overview;
mod handlers_physical;
mod handlers_reports;
mod handlers_transfers;
mod handlers_write;
mod repo;
mod repo_adjust;
mod repo_fifo;
mod repo_ops;
mod repo_physical;
mod repo_transfer;
mod repo_write;

use axum::{
    Router,
    routing::{delete, get, post},
};
pub use handlers::StockState;

pub fn routes(state: StockState) -> Router {
    Router::new()
        .route("/api/inventory/low-stock", get(handlers::low_stock))
        .route("/api/inventory/replenishment", get(handlers::replenishment))
        .route("/api/inventory/logs", get(handlers::logs))
        .route(
            "/api/inventory/transfers",
            get(handlers_transfers::transfers),
        )
        .route(
            "/api/inventory/stock-overview",
            get(handlers_overview::stock_overview),
        )
        .route(
            "/api/inventory/product-lookup",
            get(handlers_overview::product_lookup),
        )
        .route("/api/inventory/adjust", post(handlers_write::adjust))
        .route(
            "/api/inventory/bulk-adjust",
            post(handlers_write::bulk_adjust),
        )
        .route("/api/inventory/valuation", get(handlers_reports::valuation))
        .route(
            "/api/inventory/valuation/managed",
            get(handlers_reports::managed_valuation),
        )
        .route("/api/inventory/ledger", get(handlers_reports::ledger))
        .route(
            "/api/inventory/reports/fast-moving",
            get(handlers_reports::fast_moving),
        )
        .route(
            "/api/inventory/reports/dead-stock",
            get(handlers_reports::dead_stock),
        )
        .route("/api/inventory/reports/aging", get(handlers_reports::aging))
        .route("/api/inventory/transfer", post(handlers_write::transfer))
        .route(
            "/api/inventory/transfer-requests",
            get(handlers_transfers::transfer_requests),
        )
        .route(
            "/api/inventory/transfer-requests/{id}/approve",
            post(handlers_write::approve),
        )
        .route(
            "/api/inventory/transfer-requests/{id}/reject",
            post(handlers_write::reject),
        )
        .route("/api/inventory/reconcile", post(handlers_write::reconcile))
        .route(
            "/api/inventory/reconcile/apply",
            post(handlers_write::reconcile_apply),
        )
        .route(
            "/api/inventory/reconcile/fix-all",
            post(handlers_write::reconcile_fix_all),
        )
        .route(
            "/api/inventory/reconciliation/q8-settle",
            post(handlers_write::q8_settle),
        )
        .route(
            "/api/inventory/physical",
            get(handlers_physical::physical_list),
        )
        .route(
            "/api/inventory/physical/adjust",
            post(handlers_write::physical_adjust),
        )
        .route(
            "/api/inventory/physical/bulk-adjust",
            post(handlers_write::physical_bulk_adjust),
        )
        .route(
            "/api/inventory/physical/reservations",
            get(handlers_physical::reservations),
        )
        .route(
            "/api/inventory/physical/reservations/{id}",
            delete(handlers_write::release_reservation_handler),
        )
        .with_state(state)
}
