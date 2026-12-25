//! Node `dispatch` routes. Wave 24 lane B: all 7 former
//! unconditional 501 mounts implemented / conditional seam.
mod dto;
mod handlers;
mod handlers_write;
mod logic;
mod repo;
mod repo_status;
mod repo_write;
use axum::{
    Router,
    routing::{delete, get, patch, post},
};
use handlers as h;
pub use handlers::DispatchState;
use handlers_write as w;
pub(crate) use handlers_write::update_status as update_dispatch_status;
pub fn routes(state: DispatchState) -> Router {
    Router::new()
        .route("/api/dispatch", get(h::list).post(w::create))
        .route("/api/dispatch/{p1}", delete(w::remove).get(h::get_one))
        .route("/api/dispatch/{p1}/assign", post(w::assign))
        .route(
            "/api/dispatch/{p1}/confirm-panel-cancel",
            post(w::confirm_panel_cancel),
        )
        .route(
            "/api/dispatch/{p1}/resolve-flagged",
            post(h::resolve_flagged),
        )
        .route("/api/dispatch/{p1}/status", patch(w::update_status))
        .route("/api/dispatch/cancel-preview", post(w::cancel_preview))
        .route("/api/dispatch/flagged", get(h::flagged))
        .route("/api/dispatch/metrics", get(h::metrics))
        .route("/api/dispatch/sync-status", post(w::sync_status))
        .with_state(state)
}
