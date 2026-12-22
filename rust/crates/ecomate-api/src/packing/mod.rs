//! Node `packing` routes (wave10 SQL legs). Locks are DB rows
//! (`PackingLock`), not Redis — verified in packing.service.ts.
mod dto;
mod handlers;
mod repo;
use axum::{
    Router,
    routing::{delete, get, post},
};
use handlers as h;
pub use handlers::PackingState;
pub fn routes(state: PackingState) -> Router {
    Router::new()
        .route("/api/packing/check/{p1}", get(h::check))
        .route("/api/packing/history", get(h::history))
        .route("/api/packing/locks", get(h::locks))
        .route("/api/packing/queue", get(h::queue))
        .route("/api/packing/queue/{p1}", get(h::open_order))
        .route("/api/packing/queue/{p1}/detail", get(h::detail))
        .route("/api/packing/queue/{p1}/done", post(h::mark_done))
        .route("/api/packing/queue/{p1}/hold", post(h::mark_hold))
        .route("/api/packing/queue/{p1}/lock", delete(h::release_lock))
        .route("/api/packing/queue/{p1}/scan", post(h::scan))
        .route("/api/packing/stats", get(h::stats))
        .with_state(state)
}
