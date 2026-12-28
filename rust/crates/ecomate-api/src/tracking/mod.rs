//! Node `tracking` routes (wave 9: source-policy + config).
mod dto;
mod handlers;
mod handlers_admin;
mod handlers_capture;
pub mod handlers_groups;
mod handlers_identity;
mod handlers_monitoring;
pub(crate) mod handlers_shared;
mod repo;
use axum::{
    Router,
    routing::{get, post},
};
use handlers as h;
pub use handlers::TrackingState;
use handlers_admin as a;
use handlers_capture as c;
use handlers_groups as g;
use handlers_identity as i;
use handlers_monitoring as m;
pub fn routes(state: TrackingState) -> Router {
    Router::new()
        .route("/api/tracking/admin/dead", get(a::dead))
        .route("/api/tracking/admin/delete", post(m::delete_erasure))
        .route(
            "/api/tracking/admin/monitoring/coverage",
            get(m::monitoring),
        )
        .route("/api/tracking/admin/monitoring/dedup", get(m::monitoring))
        .route("/api/tracking/admin/monitoring/emq", get(m::monitoring))
        .route(
            "/api/tracking/admin/monitoring/failures",
            get(m::monitoring),
        )
        .route(
            "/api/tracking/admin/monitoring/freshness",
            get(m::monitoring),
        )
        .route("/api/tracking/admin/monitoring/health", get(a::health))
        .route(
            "/api/tracking/admin/monitoring/health-score",
            get(m::monitoring),
        )
        .route(
            "/api/tracking/admin/monitoring/mirror-capture",
            get(m::monitoring),
        )
        .route(
            "/api/tracking/admin/monitoring/overview",
            get(m::monitoring),
        )
        .route(
            "/api/tracking/admin/monitoring/purchase-reconciliation",
            get(m::monitoring),
        )
        .route("/api/tracking/admin/monitoring/quality", get(m::monitoring))
        .route(
            "/api/tracking/admin/monitoring/timeline",
            get(m::monitoring),
        )
        .route(
            "/api/tracking/admin/monitoring/watchdog",
            get(m::monitoring),
        )
        .route("/api/tracking/admin/replay/{p1}", post(a::replay))
        .route("/api/tracking/admin/replay/bulk", post(a::replay_bulk))
        .route(
            "/api/tracking/admin/groups",
            get(g::groups_get).put(g::groups_put),
        )
        .route(
            "/api/tracking/admin/source-policy",
            get(h::source_policy_get).post(h::source_policy_post),
        )
        .route("/api/tracking/config", get(h::config))
        .route("/api/tracking/context", post(c::context))
        .route("/api/tracking/events", post(c::events))
        .route("/api/tracking/identity", get(i::identity))
        .route("/api/tracking/page-view", post(c::page_view))
        .with_state(state)
}
