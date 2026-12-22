//! Node `activity-logs` routes (wave13 sweep A: 3/3 SQL legs).
mod dto;
mod handlers;
mod repo;
use axum::{Router, routing::get};
use handlers as h;
pub use handlers::ActivityLogsState;
pub fn routes(state: ActivityLogsState) -> Router {
    Router::new()
        .route("/api/activity-logs", get(h::list))
        .route("/api/activity-logs/actors", get(h::actors))
        .route("/api/activity-logs/categories", get(h::categories))
        .with_state(state)
}
