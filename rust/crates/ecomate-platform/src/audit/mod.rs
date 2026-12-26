//! audit module. Router = route table (3 Node routes).
//! `export` registered before `{id}` so it is never read as an id.

pub(crate) mod dto;
mod handlers;
pub(crate) mod record;
mod repo;

use axum::Router;
use axum::routing::get;

use crate::state::PlatformState;

/// audit router (3 routes).
pub fn router(state: PlatformState) -> Router {
    Router::new()
        .route("/api/audit", get(handlers::list_audit))
        .route("/api/audit/export", get(handlers::export_audit))
        .route("/api/audit/{id}", get(handlers::detail_audit))
        .with_state(state)
}
