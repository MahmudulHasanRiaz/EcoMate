//! Node `shipping` routes (wave 11 sweep SQL legs, 8/8).
mod dto;
mod handlers;
mod repo;
use axum::{
    Router,
    routing::{delete, get},
};
use handlers as h;
pub use handlers::ShippingState;
pub(crate) use repo::{DeliveryScope, delivery_state, lock_delivery_rate};
pub fn routes(state: ShippingState) -> Router {
    Router::new()
        .route(
            "/api/shipping/options",
            get(h::list_options).post(h::create_option),
        )
        .route(
            "/api/shipping/options/{p1}",
            delete(h::delete_option).put(h::update_option),
        )
        .route(
            "/api/shipping/zones",
            get(h::list_zones).post(h::create_zone),
        )
        .route(
            "/api/shipping/zones/{p1}",
            delete(h::delete_zone).put(h::update_zone),
        )
        .with_state(state)
}
