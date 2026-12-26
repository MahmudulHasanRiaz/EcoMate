//! usage module (6 routes): overview, tenant usage and
//! limit-override writes over UsageDaily + TenantLimitOverride;
//! refresh fetches tenant backends and upserts snapshots, plus
//! the scheduled sweep (spawn_usage_refresh).

#[allow(dead_code)]
pub(crate) mod dto;
mod handlers;
mod repo;

use axum::Router;
use axum::routing::{delete, get, post};

use crate::state::PlatformState;

pub use repo::spawn_usage_refresh;

/// Operator-triggered full usage refresh (billing jobs leg).
pub(crate) async fn refresh_all(
    state: &PlatformState,
    op: &crate::operator::OperatorContext,
) -> Result<serde_json::Value, crate::error::ApiError> {
    repo::refresh_all(state, &repo::UsageIdentity::Operator(op.clone())).await
}

/// usage router (6 routes).
pub fn router(state: PlatformState) -> Router {
    Router::new()
        .route("/api/usage/overview", get(handlers::overview))
        .route("/api/usage/refresh", post(handlers::refresh))
        .route("/api/usage/tenants/{id}", get(handlers::tenant_usage))
        .route(
            "/api/usage/tenants/{id}/overrides/{key}",
            delete(handlers::delete_override).put(handlers::put_override),
        )
        .route(
            "/api/usage/tenants/{id}/refresh",
            post(handlers::tenant_refresh),
        )
        .with_state(state)
}
