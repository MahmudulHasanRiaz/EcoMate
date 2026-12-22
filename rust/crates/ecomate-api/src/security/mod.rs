//! Node `security` routes (wave13 sweep, 2/2 real SQL legs).
mod dto;
mod handlers;
mod repo;
use axum::{Router, routing::get};
use handlers as h;
pub use handlers::SecurityState;
pub fn routes(state: SecurityState) -> Router {
    Router::new()
        // GET SecurityController::getBlockInfo (public)
        .route("/api/security/block-info", get(h::get_block_info))
        // GET SecurityController::getAutoBlockStats
        .route(
            "/api/security/auto-block-stats",
            get(h::get_auto_block_stats),
        )
        .with_state(state)
}
