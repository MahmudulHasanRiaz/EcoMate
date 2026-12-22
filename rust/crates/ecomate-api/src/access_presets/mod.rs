//! Node `access-presets` routes (wave12 sweep, 5/5 SQL legs).
mod dto;
mod handlers;
mod repo;
use axum::{
    Router,
    routing::{delete, get},
};
use handlers as h;
pub use handlers::AccessPresetsState;
pub fn routes(state: AccessPresetsState) -> Router {
    Router::new()
        // GET AccessPresetsController::findAll; POST ::create
        .route("/api/access-presets", get(h::find_all).post(h::create))
        // DELETE ::remove; GET ::findOne; PUT ::update
        .route(
            "/api/access-presets/{p1}",
            delete(h::remove).get(h::find_one).put(h::update),
        )
        .with_state(state)
}
