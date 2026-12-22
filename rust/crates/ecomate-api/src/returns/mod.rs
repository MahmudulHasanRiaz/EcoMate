//! Node `returns` routes (wave 11 sweep SQL legs, 4/7).
mod dto;
mod handlers;
mod repo;
use axum::{
    Router,
    routing::{get, post, put},
};
use handlers as h;
pub use handlers::ReturnsState;
pub fn routes(state: ReturnsState) -> Router {
    Router::new()
        .route("/api/returns", get(h::list).post(h::create))
        .route("/api/returns/{p1}", get(h::get_one))
        .route("/api/returns/{p1}/close", post(h::close))
        .route("/api/returns/{p1}/mark-damaged", post(h::mark_damaged))
        .route("/api/returns/{p1}/mark-received", post(h::mark_received))
        .route("/api/returns/{p1}/refund", put(h::link_refund))
        .with_state(state)
}
