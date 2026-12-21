//! Courier-manager routes (56). Coverage:
//! rust/STORES-COURIER-COVERAGE.md. Guards enforced by guard lane;
//! webhook routes verify signatures in integrations lane first.

mod dto;
mod handlers;
mod repo;

use axum::{
    Router,
    routing::{delete, get, patch, post, put},
};
use handlers::{dispatch, not_yet, set_enabled};

/// Node-identical route table (courier-manager module, 56 routes).
/// Dispatch/enabled validate the courier name; every other leg is
/// honest 501 until parity lands.
pub fn routes() -> Router {
    Router::new()
        .route("/api/couriers/accounts", get(not_yet))
        .route("/api/couriers/accounts/{courier}", post(not_yet))
        .route("/api/couriers/accounts/{id}", delete(not_yet).put(not_yet))
        .route("/api/couriers/accounts/{id}/make-default", post(not_yet))
        .route(
            "/api/couriers/carrybee/cancel/{consignmentId}",
            post(not_yet),
        )
        .route(
            "/api/couriers/carrybee/details/{consignmentId}",
            get(not_yet),
        )
        .route(
            "/api/couriers/channel-assignments",
            get(not_yet).post(not_yet),
        )
        .route(
            "/api/couriers/channel-assignments/{id}",
            delete(not_yet).put(not_yet),
        )
        .route("/api/couriers/channel-options", get(not_yet))
        .route("/api/couriers/cities", get(not_yet))
        .route("/api/couriers/credential-sets", get(not_yet).post(not_yet))
        .route(
            "/api/couriers/credential-sets/{id}",
            delete(not_yet).put(not_yet),
        )
        .route(
            "/api/couriers/credential-sets/{id}/make-default",
            post(not_yet),
        )
        .route("/api/couriers/credential-sets/{id}/reveal", get(not_yet))
        .route("/api/couriers/credentials", get(not_yet))
        .route("/api/couriers/credentials/{courier}", put(not_yet))
        .route(
            "/api/couriers/credentials/{courier}/enabled",
            patch(set_enabled),
        )
        .route(
            "/api/couriers/credentials/{courier}/generate-webhook-secret",
            post(not_yet),
        )
        .route("/api/couriers/credentials/{courier}/reveal", get(not_yet))
        .route("/api/couriers/customer-history", get(not_yet))
        .route("/api/couriers/customer-history/refresh", post(not_yet))
        .route("/api/couriers/default-note", get(not_yet).put(not_yet))
        .route("/api/couriers/dispatch-logs", get(not_yet))
        .route("/api/couriers/dispatch/{courier}", post(dispatch))
        .route("/api/couriers/order-tracking/{orderId}", get(not_yet))
        .route("/api/couriers/pathao/bulk", post(not_yet))
        .route("/api/couriers/pathao/info/{consignmentId}", get(not_yet))
        .route("/api/couriers/redx/cancel/{trackingId}", patch(not_yet))
        .route("/api/couriers/redx/charge", get(not_yet))
        .route("/api/couriers/redx/parcel/{trackingId}", get(not_yet))
        .route("/api/couriers/redx/track/{trackingId}", get(not_yet))
        .route("/api/couriers/steadfast/balance", get(not_yet))
        .route("/api/couriers/steadfast/bulk", post(not_yet))
        .route("/api/couriers/steadfast/payment/{id}", get(not_yet))
        .route("/api/couriers/steadfast/payments", get(not_yet))
        .route("/api/couriers/steadfast/police-stations", get(not_yet))
        .route("/api/couriers/steadfast/reconcile-return", post(not_yet))
        .route("/api/couriers/steadfast/return", post(not_yet))
        .route("/api/couriers/steadfast/return/{id}", get(not_yet))
        .route("/api/couriers/steadfast/returns", get(not_yet))
        .route("/api/couriers/webhook-attempts", get(not_yet))
        .route("/api/couriers/webhook-attempts/{id}", get(not_yet))
        .route(
            "/api/couriers/webhook-attempts/summary/{courier}",
            get(not_yet),
        )
        .route("/api/couriers/webhook-status", get(not_yet))
        .route("/api/couriers/webhook/{courier}", post(not_yet))
        .route("/api/couriers/zones", get(not_yet))
        .route("/api/webhooks/courier/carrybee", post(not_yet))
        .route("/api/webhooks/courier/pathao", post(not_yet))
        .route("/api/webhooks/courier/redx", post(not_yet))
        .route("/api/webhooks/courier/steadfast", post(not_yet))
}
