//! Node `hr-ledgers` routes (wave12 sweep SQL legs, 6/6).
mod dto;
mod handlers;
mod repo;
use axum::{
    Router,
    routing::{get, post},
};
use handlers as h;
pub use handlers::HrLedgersState;
pub fn routes(state: HrLedgersState) -> Router {
    Router::new()
        .route(
            "/api/hr/deductions",
            get(h::list_deductions).post(h::create_deduction),
        )
        .route(
            "/api/hr/deductions/{p1}/approve",
            post(h::approve_deduction),
        )
        .route(
            "/api/hr/earnings",
            get(h::list_earnings).post(h::create_earning),
        )
        .route("/api/hr/earnings/{p1}/approve", post(h::approve_earning))
        .with_state(state)
}
