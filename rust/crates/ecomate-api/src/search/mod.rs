//! Node `search` routes (wave13 sweep, 1/1 real SQL leg).
mod dto;
mod handlers;
mod repo;
use axum::{Router, routing::get};
use handlers as h;
pub use handlers::SearchState;
pub fn routes(state: SearchState) -> Router {
    Router::new()
        // GET SearchController::search
        .route("/api/admin/search", get(h::search))
        .with_state(state)
}
