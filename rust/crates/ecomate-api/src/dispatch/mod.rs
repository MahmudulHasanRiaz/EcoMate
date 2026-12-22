//! Node `dispatch` routes (wave 9: read cluster + resolve-flagged).
mod dto;
mod handlers;
mod repo;
use axum::{
    Router,
    routing::{delete, get, patch, post},
};
use handlers as h;
pub use handlers::DispatchState;
pub fn routes(state: DispatchState) -> Router {
    Router::new()
        .route("/api/dispatch", get(h::list).post(h::not_yet))
        .route("/api/dispatch/{p1}", delete(h::not_yet).get(h::get_one))
        .route("/api/dispatch/{p1}/assign", post(h::not_yet))
        .route("/api/dispatch/{p1}/confirm-panel-cancel", post(h::not_yet))
        .route(
            "/api/dispatch/{p1}/resolve-flagged",
            post(h::resolve_flagged),
        )
        .route("/api/dispatch/{p1}/status", patch(h::not_yet))
        .route("/api/dispatch/cancel-preview", post(h::not_yet))
        .route("/api/dispatch/flagged", get(h::flagged))
        .route("/api/dispatch/metrics", get(h::metrics))
        .route("/api/dispatch/sync-status", post(h::not_yet))
        .with_state(state)
}
