//! Node `cod-mismatch` routes (wave13 sweep B, 2/2 SQL legs).
mod dto;
mod handlers;
mod repo;
use axum::{
    Router,
    routing::{get, post},
};
use handlers as h;
pub use handlers::CodMismatchState;
pub fn routes(state: CodMismatchState) -> Router {
    Router::new()
        // GET CodMismatchController::list
        .route("/api/orders/{id}/cod-alerts", get(h::list))
        // POST CodMismatchController::resolve
        .route("/api/orders/{id}/cod-alerts/{p2}/resolve", post(h::resolve))
        .with_state(state)
}
