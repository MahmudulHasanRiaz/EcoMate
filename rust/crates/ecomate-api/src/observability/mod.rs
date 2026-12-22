//! Node `observability` metrics route (wave13 sweep, 1/1 partial:
//! pool gauge live; http/queue/alert/default series have no Rust
//! registry yet — see handlers.rs + SWEEP5-C.md).
mod dto;
mod handlers;
mod repo;
use axum::{Router, routing::get};
use handlers as h;
pub use handlers::ObservabilityState;
pub fn routes(state: ObservabilityState) -> Router {
    Router::new()
        // GET MetricsController::scrape (public; Node serves this
        // at root /metrics outside the /api prefix — inventory path
        // /api/metrics kept, see SWEEP5-C.md gap)
        .route("/api/metrics", get(h::scrape))
        .with_state(state)
}
