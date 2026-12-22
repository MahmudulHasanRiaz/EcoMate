//! Node `tasks` routes (wave 9 sweep SQL legs).
mod dto;
mod handlers;
mod repo;
use axum::{
    Router,
    routing::{delete, get, post},
};
use handlers as h;
pub use handlers::TasksState;
pub fn routes(state: TasksState) -> Router {
    Router::new()
        .route("/api/tasks", get(h::list).post(h::create))
        .route(
            "/api/tasks/{p1}",
            delete(h::remove).get(h::get_one).put(h::update),
        )
        .route(
            "/api/tasks/{p1}/time-entries",
            get(h::time_entries).post(h::log_time),
        )
        .route("/api/tasks/{p1}/timer/pause", post(h::pause_timer))
        .route("/api/tasks/{p1}/timer/resume", post(h::resume_timer))
        .route("/api/tasks/{p1}/timer/start", post(h::start_timer))
        .route("/api/tasks/{p1}/timer/stop", post(h::stop_timer))
        .route("/api/tasks/bulk-delete", post(h::bulk_delete))
        .route("/api/tasks/bulk-update", post(h::bulk_update))
        .route("/api/tasks/employee/{p1}", get(h::employee_tasks))
        .route("/api/tasks/productivity-report", get(h::productivity))
        .with_state(state)
}
