//! jobs module. Router = route table (5 Node routes).
//! Literal `all`/`tls-health` segments register before `{name}`.

pub(crate) mod dto;
mod handlers;
mod repo;

use axum::Router;
use axum::routing::{get, post};

use crate::state::PlatformState;

/// jobs router (5 routes).
pub fn router(state: PlatformState) -> Router {
    Router::new()
        .route("/api/jobs", get(handlers::list_jobs))
        .route("/api/jobs/all/run", post(handlers::run_all))
        .route("/api/jobs/history", get(handlers::job_history))
        .route("/api/jobs/tls-health", get(handlers::tls_status))
        .route("/api/jobs/tls-health/run", post(handlers::run_tls))
        .route("/api/jobs/{name}/run", post(handlers::run_job))
        .with_state(state)
}
