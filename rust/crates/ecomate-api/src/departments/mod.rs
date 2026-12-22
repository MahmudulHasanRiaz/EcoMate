//! Node `departments` routes (wave12 sweep, 5/5 SQL legs).
mod dto;
mod handlers;
mod repo;
use axum::{
    Router,
    routing::{delete, get},
};
use handlers as h;
pub use handlers::DepartmentsState;
pub fn routes(state: DepartmentsState) -> Router {
    Router::new()
        // GET DepartmentsController::findAll; POST ::create
        .route("/api/departments", get(h::find_all).post(h::create))
        // DELETE ::remove; GET ::findOne; PUT ::update
        .route(
            "/api/departments/{p1}",
            delete(h::remove).get(h::find_one).put(h::update),
        )
        .with_state(state)
}
