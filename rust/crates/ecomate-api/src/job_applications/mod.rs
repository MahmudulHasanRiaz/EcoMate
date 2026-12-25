//! Node `job-applications` routes (wave12 sweep, 5 routes:
//! list/detail/update SQL; CV storage download/delete via
//! cv_storage private-local legs).
pub(crate) mod cv_storage;
mod dto;
mod handlers;
mod repo;
use axum::{
    Router,
    routing::{delete, get},
};
pub(crate) use dto::sanitize_cv_name as sanitize_cv_name_pub;
use handlers as h;
pub use handlers::JobApplicationsState;
pub fn routes(state: JobApplicationsState) -> Router {
    Router::new()
        .route("/api/hr/job-applications", get(h::list))
        .route(
            "/api/hr/job-applications/{p1}",
            get(h::find_one).patch(h::update),
        )
        .route(
            "/api/hr/job-applications/{p1}/cv",
            delete(h::delete_cv).get(h::download_cv),
        )
        .with_state(state)
}
