//! Courier-manager routes (56). Coverage:
//! rust/STORES-COURIER-COVERAGE.md. Guards enforced by guard lane;
//! webhook intake (legacy + 4) in handlers_webhook* (wave 20).

mod dto;
mod handlers;
mod handlers_accounts;
mod handlers_history;
mod handlers_history_fetch;
mod handlers_provider;
mod handlers_reconcile;
mod handlers_sets;
mod handlers_webhook;
mod handlers_webhook_advance;
mod handlers_webhook_attempt;
mod handlers_webhook_auth;
mod handlers_webhook_repo;
mod handlers_webhook_returns;
mod handlers_webhook_service;
mod handlers_webhook_service2;
mod handlers_webhook_service3;
mod handlers_webhook_timeline;
mod repo;

use axum::{
    Router,
    routing::{delete, get, patch, post, put},
};
use handlers as h;
use handlers_accounts as ha;
use handlers_history as hh;
use handlers_provider as hp;
use handlers_reconcile as hr;
use handlers_sets as hs;
use handlers_webhook as hw;

pub use handlers::CourierState;
pub(crate) use handlers_provider::cancel_dispatch;

/// Node-identical route table (courier-manager module, 56 routes).
/// All 56 mounts wired (wave 23: sets/history/reconcile);
/// conditional 501 legs named in handlers/coverage doc.
pub fn routes(state: CourierState) -> Router {
    Router::new()
        .route("/api/couriers/accounts", get(ha::list_accounts))
        .route("/api/couriers/accounts/{id}", post(ha::create_account))
        .route(
            "/api/couriers/accounts/{id}",
            delete(ha::delete_account).put(ha::update_account),
        )
        .route(
            "/api/couriers/accounts/{id}/make-default",
            post(ha::make_default),
        )
        .route(
            "/api/couriers/carrybee/cancel/{consignmentId}",
            post(hp::carrybee_cancel),
        )
        .route(
            "/api/couriers/carrybee/details/{consignmentId}",
            get(hp::carrybee_details),
        )
        .route(
            "/api/couriers/channel-assignments",
            get(ha::list_assignments).post(ha::create_assignment),
        )
        .route(
            "/api/couriers/channel-assignments/{id}",
            delete(ha::delete_assignment).put(ha::update_assignment),
        )
        .route("/api/couriers/channel-options", get(ha::channel_options))
        .route("/api/couriers/cities", get(hp::cities))
        .route(
            "/api/couriers/credential-sets",
            get(hs::list_credential_sets).post(hs::create_credential_set),
        )
        .route(
            "/api/couriers/credential-sets/{id}",
            delete(hs::delete_credential_set).put(hs::update_credential_set),
        )
        .route(
            "/api/couriers/credential-sets/{id}/make-default",
            post(hs::make_default_credential_set),
        )
        .route(
            "/api/couriers/credential-sets/{id}/reveal",
            get(hs::reveal_credential_set),
        )
        .route("/api/couriers/credentials", get(h::list_credentials))
        .route(
            "/api/couriers/credentials/{courier}",
            put(h::upsert_credentials),
        )
        .route(
            "/api/couriers/credentials/{courier}/enabled",
            patch(h::set_enabled),
        )
        .route(
            "/api/couriers/credentials/{courier}/generate-webhook-secret",
            post(h::generate_webhook_secret),
        )
        .route(
            "/api/couriers/credentials/{courier}/reveal",
            get(h::reveal_credentials),
        )
        .route("/api/couriers/customer-history", get(hh::customer_history))
        .route(
            "/api/couriers/customer-history/refresh",
            post(hh::refresh_customer_history),
        )
        .route(
            "/api/couriers/default-note",
            get(h::get_default_note).put(h::set_default_note),
        )
        .route("/api/couriers/dispatch-logs", get(h::dispatch_logs))
        .route("/api/couriers/dispatch/{courier}", post(hp::dispatch_book))
        .route(
            "/api/couriers/order-tracking/{orderId}",
            get(h::order_tracking),
        )
        .route("/api/couriers/pathao/bulk", post(hp::pathao_bulk))
        .route(
            "/api/couriers/pathao/info/{consignmentId}",
            get(hp::pathao_info),
        )
        .route(
            "/api/couriers/redx/cancel/{trackingId}",
            patch(hp::redx_cancel),
        )
        .route("/api/couriers/redx/charge", get(hp::redx_charge))
        .route(
            "/api/couriers/redx/parcel/{trackingId}",
            get(hp::redx_parcel),
        )
        .route("/api/couriers/redx/track/{trackingId}", get(hp::redx_track))
        .route(
            "/api/couriers/steadfast/balance",
            get(hp::steadfast_balance),
        )
        .route("/api/couriers/steadfast/bulk", post(hp::steadfast_bulk))
        .route(
            "/api/couriers/steadfast/payment/{id}",
            get(hp::steadfast_payment),
        )
        .route(
            "/api/couriers/steadfast/payments",
            get(hp::steadfast_payments),
        )
        .route(
            "/api/couriers/steadfast/police-stations",
            get(hp::steadfast_police_stations),
        )
        .route(
            "/api/couriers/steadfast/reconcile-return",
            post(hr::steadfast_reconcile_return),
        )
        .route(
            "/api/couriers/steadfast/return",
            post(hp::steadfast_create_return),
        )
        .route(
            "/api/couriers/steadfast/return/{id}",
            get(hp::steadfast_return),
        )
        .route(
            "/api/couriers/steadfast/returns",
            get(hp::steadfast_returns),
        )
        .route("/api/couriers/webhook-attempts", get(h::webhook_attempts))
        .route(
            "/api/couriers/webhook-attempts/{id}",
            get(h::webhook_attempt_detail),
        )
        .route(
            "/api/couriers/webhook-attempts/summary/{courier}",
            get(h::webhook_attempt_summary),
        )
        .route("/api/couriers/webhook-status", get(h::webhook_status))
        .route("/api/couriers/webhook/{courier}", post(hw::legacy))
        .route("/api/couriers/zones", get(hp::zones))
        .route("/api/webhooks/courier/carrybee", post(hw::carrybee))
        .route("/api/webhooks/courier/pathao", post(hw::pathao))
        .route("/api/webhooks/courier/redx", post(hw::redx))
        .route("/api/webhooks/courier/steadfast", post(hw::steadfast))
        .with_state(state)
}
