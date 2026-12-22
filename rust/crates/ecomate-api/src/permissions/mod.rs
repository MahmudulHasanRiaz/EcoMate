//! Node `permissions` routes (wave13 sweep, 2/2 real, no DB):
//! static catalogue from `permission-catalogue.ts` (see repo.rs).
mod dto;
mod handlers;
mod repo;
use axum::{Router, routing::get};
use handlers as h;
pub fn routes() -> Router {
    Router::new()
        // GET PermissionsController::getCatalogue
        .route("/api/permissions/catalogue", get(h::get_catalogue))
        // GET PermissionsController::getKeys
        .route("/api/permissions/keys", get(h::get_keys))
}
