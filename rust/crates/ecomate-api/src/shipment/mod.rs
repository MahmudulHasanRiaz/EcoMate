//! Node `shipment` routes (wave13 sweep B, 3/3 SQL legs).
mod dto;
mod handlers;
mod repo;
use axum::{Router, routing::get};
use handlers as h;
pub use handlers::ShipmentState;
pub fn routes(state: ShipmentState) -> Router {
    Router::new()
        // GET ShipmentController::findAll
        .route("/api/shipments", get(h::find_all))
        // GET ::findByOrderId; PUT ::createOrUpdate
        .route(
            "/api/shipments/order/{p1}",
            get(h::find_by_order_id).put(h::create_or_update),
        )
        .with_state(state)
}
