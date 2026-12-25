//! Node `refunds` routes (findAll/findOne/updateStatus SQL legs;
//! create money cascade in create.rs).
pub(crate) mod create;
mod dto;
mod handlers;
mod repo;
use axum::{
    Router,
    routing::{get, put},
};
use handlers as h;
pub use handlers::RefundsState;
pub fn routes(state: RefundsState) -> Router {
    Router::new()
        .route("/api/refunds", get(h::find_all).post(h::create))
        .route("/api/refunds/{p1}", get(h::find_one))
        .route("/api/refunds/{p1}/status", put(h::update_status))
        .with_state(state)
}
