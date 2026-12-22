//! Node `pos-analytics` routes (wave13 sweep B, 2/3 SQL legs).
//! overview/transactions real; export.xlsx honest 501 after
//! impersonation + session/range validation (ExcelJS seam absent).
mod dto;
mod handlers;
mod repo;
use axum::{Router, routing::get};
use handlers as h;
pub use handlers::PosAnalyticsState;
pub fn routes(state: PosAnalyticsState) -> Router {
    Router::new()
        // GET PosAnalyticsController::export
        .route("/api/pos/analytics/export.xlsx", get(h::export))
        // GET PosAnalyticsController::overview
        .route("/api/pos/analytics/overview", get(h::overview))
        // GET PosAnalyticsController::transactions
        .route("/api/pos/analytics/transactions", get(h::transactions))
        .with_state(state)
}
