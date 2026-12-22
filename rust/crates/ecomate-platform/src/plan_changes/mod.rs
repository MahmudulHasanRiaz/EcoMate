//! plan_changes module (15 routes). Wave 28 lane 2 implemented
//! the remaining money legs: quote create/accept, internal
//! request create, apply, approve-payment (metered close-out =
//! named conditional 501 before any write).

// Pure rules golden-tested; SQL legs consume them next slice.
#[allow(dead_code)]
pub(crate) mod dto;
mod handlers;
mod handlers_write;
mod repo;
mod repo_write;

use axum::Router;
use axum::routing::{get, post};

use crate::state::PlatformState;

/// plan_changes router (15 routes).
pub fn router(state: PlatformState) -> Router {
    Router::new()
        .route("/api/billing/quotes", get(handlers::list_quotes))
        .route("/api/billing/quotes/{id}", get(handlers::get_quote))
        .route(
            "/api/billing/quotes/{id}/accept",
            post(handlers_write::accept_quote),
        )
        .route(
            "/api/billing/quotes/{id}/decline",
            post(handlers::decline_quote),
        )
        .route("/api/billing/quotes/{id}/send", post(handlers::send_quote))
        .route(
            "/api/billing/quotes/tenant/{tenantId}",
            get(handlers::list_quotes_for_tenant).post(handlers_write::create_quote),
        )
        .route(
            "/api/internal/tenants/{tenantId}/plan-change-requests",
            get(handlers::internal_list).post(handlers_write::internal_create),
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
            post(handlers_write::apply_request),
        )
        .route(
            "/api/plan-change-requests/{id}/approve-payment",
            post(handlers_write::approve_payment),
        )
        .route(
            "/api/plan-change-requests/{id}/reject",
            post(handlers::reject_request),
        )
        .with_state(state)
}
