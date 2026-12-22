//! Node `designations` routes (wave12 sweep, 5/5 SQL legs).
mod dto;
mod handlers;
mod repo;
use axum::{
    Router,
    routing::{delete, get},
};
use handlers as h;
pub use handlers::DesignationsState;
pub fn routes(state: DesignationsState) -> Router {
    Router::new()
        // GET DesignationsController::findAll; POST ::create
        .route("/api/designations", get(h::find_all).post(h::create))
        // DELETE ::remove; GET ::findOne; PUT ::update
        .route(
            "/api/designations/{p1}",
            delete(h::remove).get(h::find_one).put(h::update),
        )
        .with_state(state)
}
