//! Node `hr` extra routes (wave12 sweep SQL legs, 6/6):
//! overview, workforce overview, order performance +
//! drilldown + backfill, task performance.
mod dto;
mod handlers;
mod repo;
mod repo_backfill;
mod repo_perf;
mod repo_tasks;
use axum::{
    Router,
    routing::{get, post},
};
use handlers as h;
pub use handlers::HrExtraState;
pub fn routes(state: HrExtraState) -> Router {
    Router::new()
        .route("/api/hr/overview", get(h::overview))
        .route("/api/hr/overview/workforce", get(h::overview_workforce))
        .route("/api/hr/performance/orders", get(h::order_performance))
        .route(
            "/api/hr/performance/orders/{p1}/drilldown",
            get(h::order_drilldown),
        )
        .route(
            "/api/hr/performance/orders/backfill",
            post(h::backfill_orders),
        )
        .route("/api/hr/performance/tasks", get(h::task_performance))
        .with_state(state)
}
