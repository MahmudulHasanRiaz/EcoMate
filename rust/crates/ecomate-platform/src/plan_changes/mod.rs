//! plan_changes module (wave 5 lane C sweep). Router = route table.
//! Node routes: 15 (inventory routes.csv, main 69d487c).
//! Role gates from Node controllers; DB legs honest 501 unless
//! noted in SAAS-SWEEP-COVERAGE.md. Never fake a response.

// Pure rules golden-tested; SQL legs consume them next slice.
#[allow(dead_code)]
pub(crate) mod dto;
mod handlers;
mod repo;

use axum::Router;
use axum::routing::{get, post};

use crate::state::PlatformState;

/// plan_changes router (15 routes).
pub fn router(state: PlatformState) -> Router {
    Router::new()
        .route("/api/billing/quotes", get(handlers::read_np))
        .route("/api/billing/quotes/{id}", get(handlers::read_np))
        .route("/api/billing/quotes/{id}/accept", post(handlers::write_np))
        .route("/api/billing/quotes/{id}/decline", post(handlers::write_np))
        .route("/api/billing/quotes/{id}/send", post(handlers::write_np))
        .route(
            "/api/billing/quotes/tenant/{tenantId}",
            get(handlers::read_np).post(handlers::write_np),
        )
        .route(
            "/api/internal/tenants/{tenantId}/plan-change-requests",
            get(handlers::internal_np).post(handlers::internal_np),
        )
        .route(
            "/api/internal/tenants/{tenantId}/plan-change-requests/{id}",
            get(handlers::internal_np),
        )
        .route(
            "/api/internal/tenants/{tenantId}/trial-review",
            get(handlers::internal_np),
        )
        .route("/api/plan-change-requests", get(handlers::read_np))
        .route(
            "/api/plan-change-requests/{id}/apply",
            post(handlers::write_np),
        )
        .route(
            "/api/plan-change-requests/{id}/approve-payment",
            post(handlers::write_np),
        )
        .route(
            "/api/plan-change-requests/{id}/reject",
            post(handlers::write_np),
        )
        .with_state(state)
}
