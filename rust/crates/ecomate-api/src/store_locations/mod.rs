//! Node `store-locations` routes (wave 11 sweep SQL legs, 7/7).
mod dto;
mod handlers;
mod repo;
use axum::{
    Router,
    routing::{delete, get},
};
use handlers as h;
pub use handlers::StoreLocationsState;
pub fn routes(state: StoreLocationsState) -> Router {
    Router::new()
        .route("/api/store-locations", get(h::list_public).post(h::create))
        .route(
            "/api/store-locations/{p1}",
            delete(h::remove).get(h::one_public).patch(h::update),
        )
        .route("/api/store-locations/admin", get(h::list_admin))
        .route("/api/store-locations/admin/{p1}", get(h::one_admin))
        .with_state(state)
}
