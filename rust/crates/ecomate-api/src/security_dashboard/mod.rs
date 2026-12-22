//! Node `security-dashboard` routes (wave 11 sweep SQL legs, 9/9).
mod dto;
mod handlers;
mod repo;
use axum::{Router, routing::get};
use handlers as h;
pub use handlers::SecurityDashboardState;
pub fn routes(state: SecurityDashboardState) -> Router {
    Router::new()
        .route(
            "/api/admin/security/dashboard/block-activity",
            get(h::block_activity),
        )
        .route(
            "/api/admin/security/dashboard/events/{p1}",
            get(h::get_event),
        )
        .route(
            "/api/admin/security/dashboard/events/{p1}/chain",
            get(h::get_chain),
        )
        .route(
            "/api/admin/security/dashboard/retention",
            get(h::get_retention).put(h::put_retention),
        )
        .route("/api/admin/security/dashboard/summary", get(h::summary))
        .route("/api/admin/security/dashboard/timeline", get(h::timeline))
        .route(
            "/api/admin/security/dashboard/top-offenders",
            get(h::top_offenders),
        )
        .route("/api/admin/security/dashboard/trends", get(h::trends))
        .with_state(state)
}
