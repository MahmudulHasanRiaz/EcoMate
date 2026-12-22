//! Node `tenant-subscription` routes (wave12 sweep): 5/5
//! platform-proxy legs implemented (tenant_domains pattern).
mod dto;
mod handlers;
mod repo;
use axum::{Router, routing::get};
use handlers as h;
pub use handlers::TenantSubscriptionState;
pub fn routes(state: TenantSubscriptionState) -> Router {
    Router::new()
        .route(
            "/api/subscription/plan-change-requests",
            get(h::list_requests).post(h::create_request),
        )
        .route(
            "/api/subscription/plan-change-requests/{p1}",
            get(h::get_request),
        )
        .route("/api/subscription/plans", get(h::list_plans))
        .route("/api/subscription/trial-review", get(h::trial_review))
        .with_state(state)
}
