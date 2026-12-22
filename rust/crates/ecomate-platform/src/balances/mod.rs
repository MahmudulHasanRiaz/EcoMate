//! balances module (10 routes). Wave 28 lane 2 implemented all
//! mounts: email/SMS overview, tenant balance, adjust, top-ups
//! list/create over the lot/ledger tables (exactly-once claims).

#[allow(dead_code)]
pub(crate) mod dto;
mod handlers;
mod repo;

use axum::Router;
use axum::routing::{get, post};

use crate::state::PlatformState;

/// balances router (10 routes).
pub fn router(state: PlatformState) -> Router {
    Router::new()
        .route("/api/email-balance/overview", get(handlers::email_overview))
        .route("/api/sms-balance/overview", get(handlers::sms_overview))
        .route(
            "/api/tenants/{id}/email-balance",
            get(handlers::email_balance),
        )
        .route(
            "/api/tenants/{id}/email-balance/adjust",
            post(handlers::email_adjust),
        )
        .route(
            "/api/tenants/{id}/email-topups",
            get(handlers::email_topups).post(handlers::email_create_topup),
        )
        .route("/api/tenants/{id}/sms-balance", get(handlers::sms_balance))
        .route(
            "/api/tenants/{id}/sms-balance/adjust",
            post(handlers::sms_adjust),
        )
        .route(
            "/api/tenants/{id}/sms-topups",
            get(handlers::sms_topups).post(handlers::sms_create_topup),
        )
        .with_state(state)
}
