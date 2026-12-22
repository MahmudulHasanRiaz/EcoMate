//! Node `app.controller.ts` route (wave13 sweep, 1/1 real, no DB).
mod dto;
mod handlers;
mod repo;
use axum::{Router, routing::get};
use handlers as h;
pub fn routes() -> Router {
    Router::new()
        // GET AppController::getHello (public)
        .route("/api", get(h::get_hello))
}
