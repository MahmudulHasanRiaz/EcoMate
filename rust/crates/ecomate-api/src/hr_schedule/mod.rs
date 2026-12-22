//! Node `hr-schedule` routes (wave13 sweep A: 3/3 SQL legs).
mod dto;
mod handlers;
mod repo;
use axum::{Router, routing::get};
use handlers as h;
pub use handlers::HrScheduleState;
pub fn routes(state: HrScheduleState) -> Router {
    Router::new()
        .route("/api/hr/employees/{p1}/history", get(h::get_history))
        .route(
            "/api/hr/employees/{p1}/schedule",
            get(h::get_schedule).post(h::set_schedule),
        )
        .with_state(state)
}
