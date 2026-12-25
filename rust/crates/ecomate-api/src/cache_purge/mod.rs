//! Node `cache-purge` routes (wave13 sweep B). GET version =
//! SQL leg; POST purge-all = Node 4-layer purge (backend /
//! Cloudflare / storefront / version bump), each layer reported
//! honestly — see handlers.rs for the backend-layer caveat.
mod dto;
mod handlers;
mod repo;
use axum::{
    Router,
    routing::{get, post},
};
use handlers as h;
pub use handlers::CachePurgeState;
pub fn routes(state: CachePurgeState) -> Router {
    Router::new()
        // POST CachePurgeController::purgeAll (superadmin guard upstream)
        .route("/api/cache-purge", post(h::purge_all))
        // GET CachePurgeController::getCacheVersion (@Public)
        .route("/api/cache-purge/version", get(h::get_cache_version))
        .with_state(state)
}
