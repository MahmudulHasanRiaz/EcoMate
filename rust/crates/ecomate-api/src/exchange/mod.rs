//! Node `exchange` routes (3 read legs; createFromOrder money
//! cascade in create.rs).
pub(crate) mod create;
mod dto;
mod handlers;
mod repo;
use axum::{
    Router,
    routing::{get, post},
};
use handlers as h;
pub use handlers::ExchangeState;
pub fn routes(state: ExchangeState) -> Router {
    Router::new()
        .route("/api/exchange/{p1}", get(h::find_by_id))
        .route("/api/exchange/from-order/{p1}", post(h::create_from_order))
        .route("/api/exchange/readiness/{p1}", get(h::readiness))
        .route(
            "/api/exchange/settlement-preview/{p1}",
            get(h::settlement_preview),
        )
        .with_state(state)
}
