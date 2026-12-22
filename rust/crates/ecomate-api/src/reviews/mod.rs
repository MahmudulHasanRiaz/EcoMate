//! Node `reviews` routes (wave12 sweep, 6/6 SQL legs; bridge
//! notify side effect on approve/remove not ported).
mod dto;
mod handlers;
mod repo;
use axum::{
    Router,
    routing::{delete, get, patch},
};
use handlers as h;
pub use handlers::ReviewsState;
pub fn routes(state: ReviewsState) -> Router {
    Router::new()
        .route("/api/reviews", get(h::find_all).post(h::create))
        .route("/api/reviews/{p1}", delete(h::remove))
        .route("/api/reviews/{p1}/approve", patch(h::approve))
        .route("/api/reviews/latest", get(h::find_latest))
        .route("/api/reviews/product/{p1}", get(h::find_by_product))
        .with_state(state)
}
