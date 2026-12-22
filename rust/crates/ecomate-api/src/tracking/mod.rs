//! Node `tracking` routes (wave 9: source-policy + config).
mod dto;
mod handlers;
mod repo;
use axum::{
    Router,
    routing::{get, post},
};
use handlers as h;
pub use handlers::TrackingState;
pub fn routes(state: TrackingState) -> Router {
    Router::new()
        .route("/api/tracking/admin/dead", get(h::not_yet))
        .route("/api/tracking/admin/delete", post(h::delete_validate))
        .route(
            "/api/tracking/admin/monitoring/coverage",
            get(h::monitoring_range),
        )
        .route(
            "/api/tracking/admin/monitoring/dedup",
            get(h::monitoring_range),
        )
        .route(
            "/api/tracking/admin/monitoring/emq",
            get(h::monitoring_range),
        )
        .route(
            "/api/tracking/admin/monitoring/failures",
            get(h::monitoring_range),
        )
        .route(
            "/api/tracking/admin/monitoring/freshness",
            get(h::monitoring_range),
        )
        .route("/api/tracking/admin/monitoring/health", get(h::not_yet))
        .route(
            "/api/tracking/admin/monitoring/health-score",
            get(h::monitoring_range),
        )
        .route(
            "/api/tracking/admin/monitoring/mirror-capture",
            get(h::monitoring_range),
        )
        .route(
            "/api/tracking/admin/monitoring/overview",
            get(h::monitoring_range),
        )
        .route(
            "/api/tracking/admin/monitoring/purchase-reconciliation",
            get(h::monitoring_range),
        )
        .route(
            "/api/tracking/admin/monitoring/quality",
            get(h::monitoring_range),
        )
        .route(
            "/api/tracking/admin/monitoring/timeline",
            get(h::monitoring_range),
        )
        .route(
            "/api/tracking/admin/monitoring/watchdog",
            get(h::monitoring_range),
        )
        .route("/api/tracking/admin/replay/{p1}", post(h::not_yet))
        .route("/api/tracking/admin/replay/bulk", post(h::not_yet))
        .route(
            "/api/tracking/admin/source-policy",
            get(h::source_policy_get).post(h::source_policy_post),
        )
        .route("/api/tracking/config", get(h::config))
        .route("/api/tracking/context", post(h::not_yet))
        .route("/api/tracking/events", post(h::not_yet))
        .route("/api/tracking/identity", get(h::not_yet))
        .route("/api/tracking/page-view", post(h::not_yet))
        .with_state(state)
}
