//! Node `order-sms` routes (wave12 sweep, 6/6: settings/status
//! settings/logs SQL, balance platform proxy; no send endpoint
//! exists in Node — transactional only).
mod dto;
mod handlers;
mod repo;
use axum::{Router, routing::get};
use handlers as h;
pub use handlers::OrderSmsState;
pub fn routes(state: OrderSmsState) -> Router {
    Router::new()
        .route("/api/order-sms/balance", get(h::get_balance))
        .route("/api/order-sms/logs", get(h::list_logs))
        .route(
            "/api/order-sms/settings",
            get(h::get_settings).put(h::update_setting),
        )
        .route(
            "/api/order-sms/settings/statuses",
            get(h::get_status_settings).put(h::update_status_settings),
        )
        .with_state(state)
}
