//! Node `courier` search/summary routes (wave13 sweep B, 2/2).
//! Hoorin provider leg real via reqwest; Node result/api-key
//! caches (30s/300s) not ported — every call hits provider.
mod dto;
mod handlers;
mod repo;
use axum::{Router, routing::get};
use handlers as h;
pub use handlers::CourierExtraState;
pub fn routes(state: CourierExtraState) -> Router {
    Router::new()
        // GET CourierController::search
        .route("/api/courier/search", get(h::search))
        // GET CourierController::summary
        .route("/api/courier/summary", get(h::summary))
        .with_state(state)
}
