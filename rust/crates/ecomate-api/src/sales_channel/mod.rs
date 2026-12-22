//! Node `sales-channel` routes (wave13 sweep, 2/2 real SQL legs).
mod dto;
mod handlers;
mod repo;
use axum::{Router, routing::get};
use handlers as h;
pub use handlers::SalesChannelState;
pub fn routes(state: SalesChannelState) -> Router {
    Router::new()
        // GET SalesChannelController::options
        .route("/api/sales-channel/options", get(h::options))
        // GET SalesChannelController::sources
        .route("/api/sales-channel/sources", get(h::sources))
        .with_state(state)
}
