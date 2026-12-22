//! Node `refunds` routes (wave13 sweep A: findAll/findOne/
//! updateStatus SQL legs; create guards exact + money 501).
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
