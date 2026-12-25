//! Node `job-postings` routes (wave 11 sweep SQL legs +
//! multipart apply/CV storage).
mod dto;
mod handlers;
mod repo;
use axum::{
    Router,
    routing::{get, post},
};
use handlers as h;
pub use handlers::JobPostingsState;
pub fn routes(state: JobPostingsState) -> Router {
    Router::new()
        .route("/api/hr/job-postings", get(h::list_admin).post(h::create))
        .route(
            "/api/hr/job-postings/{p1}",
            get(h::find_admin).patch(h::update),
        )
        .route("/api/jobs", get(h::list_public))
        .route("/api/jobs/{p1}", get(h::find_public))
        .route("/api/jobs/{p1}/apply", post(h::apply))
        .with_state(state)
}
