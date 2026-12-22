//! plan_changes module (15 routes). Wave 8 lane C ported 10:
//! quotes list/console/tenant/get/send/decline, console request
//! list + reject, internal list/get/trial-review. Honest 501
//! (money legs): quote create/accept, request create/apply/
//! approve-payment.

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
        .route("/api/billing/quotes", get(handlers::list_quotes))
        .route("/api/billing/quotes/{id}", get(handlers::get_quote))
        .route("/api/billing/quotes/{id}/accept", post(handlers::write_np))
        .route(
            "/api/billing/quotes/{id}/decline",
            post(handlers::decline_quote),
        )
        .route("/api/billing/quotes/{id}/send", post(handlers::send_quote))
        .route(
            "/api/billing/quotes/tenant/{tenantId}",
            get(handlers::list_quotes_for_tenant).post(handlers::write_np),
        )
        .route(
            "/api/internal/tenants/{tenantId}/plan-change-requests",
            get(handlers::internal_list).post(handlers::internal_np),
        )
        .route(
            "/api/internal/tenants/{tenantId}/plan-change-requests/{id}",
            get(handlers::internal_get),
        )
        .route(
            "/api/internal/tenants/{tenantId}/trial-review",
            get(handlers::internal_trial_review),
        )
        .route("/api/plan-change-requests", get(handlers::list_requests))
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
            post(handlers::reject_request),
        )
        .with_state(state)
}
