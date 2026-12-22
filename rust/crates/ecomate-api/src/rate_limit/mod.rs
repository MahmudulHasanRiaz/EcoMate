//! Node `common/rate-limit` route (wave13 sweep, 1/1 real, no DB).
mod dto;
mod handlers;
mod repo;
use axum::{Router, routing::get};
use handlers as h;
pub fn routes() -> Router {
    Router::new()
        // GET RateLimitController::browserCheck (public)
        .route("/api/rate-limit/browser-check", get(h::browser_check))
}
