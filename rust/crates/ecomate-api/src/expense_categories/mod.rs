//! Node `expense-categories` routes (wave12 sweep, 5/5 SQL legs).
mod dto;
mod handlers;
mod repo;
use axum::{
    Router,
    routing::{delete, get},
};
use handlers as h;
pub use handlers::ExpenseCategoriesState;
pub fn routes(state: ExpenseCategoriesState) -> Router {
    Router::new()
        // GET ExpenseCategoriesController::findAll; POST ::create
        .route("/api/expense-categories", get(h::find_all).post(h::create))
        // DELETE ::remove; GET ::findOne; PUT ::update
        .route(
            "/api/expense-categories/{p1}",
            delete(h::remove).get(h::find_one).put(h::update),
        )
        .with_state(state)
}
