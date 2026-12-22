//! Node `blocked-entries` routes (wave12 sweep, 5/5 SQL legs).
mod dto;
mod handlers;
mod repo;
use axum::{
    Router,
    routing::{get, post},
};
use handlers as h;
pub use handlers::BlockedEntriesState;
pub fn routes(state: BlockedEntriesState) -> Router {
    Router::new()
        // GET BlockedEntriesController::findAll; POST ::create
        .route("/api/blocked-entries", get(h::find_all).post(h::create))
        // POST BlockedEntriesController::unblock
        .route("/api/blocked-entries/{p1}/{p2}/unblock", post(h::unblock))
        // POST BlockedEntriesController::toggleWhitelist
        .route(
            "/api/blocked-entries/{p1}/{p2}/whitelist",
            post(h::toggle_whitelist),
        )
        // GET BlockedEntriesPublicController::checkPhone
        .route("/api/blocked-entries/check/phone/{p1}", get(h::check_phone))
        .with_state(state)
}
