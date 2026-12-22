//! Orders extra routes (wave 8): statuses, edit lock, note,
//! trash/restore, view tokens, bulk, my/public tracking,
//! remaining-fulfillment, others-info, cancel/verify/proof.
//! Wave24: update/add/remove/staff-partial implemented with
//! conditional named-seam 501s; bulk dispatch + staff list seam.

mod dto;
mod handlers;
mod handlers_partial;
mod handlers_write;
mod logic;
mod repo;
mod repo_write;

use std::sync::Arc;

use axum::Router;
use axum::routing::{delete, get, post, put};

use crate::orders::OrdersState;
use handlers as h;
use handlers_partial as hp;
use handlers_write as hw;

/// Node-identical route table for orders extra (32 routes).
pub fn routes(state: Arc<OrdersState>) -> Router {
    Router::new()
        .route("/api/order-statuses", get(h::list_order_statuses))
        .route(
            "/api/order-statuses/{p1}",
            put(h::update_order_status_config),
        )
        .route("/api/orders/{id}", put(hw::update_order))
        .route("/api/orders/{id}/cancel", post(h::cancel_by_customer))
        .route("/api/orders/{id}/items", post(hw::add_item))
        .route("/api/orders/{id}/items/{p2}", delete(hw::remove_item))
        .route(
            "/api/orders/{id}/lock",
            delete(h::release_lock).get(h::get_lock),
        )
        .route("/api/orders/{id}/lock/acquire", post(h::acquire_lock))
        .route("/api/orders/{id}/lock/heartbeat", post(h::heartbeat_lock))
        .route("/api/orders/{id}/lock/override", post(h::override_lock))
        .route("/api/orders/{id}/note", post(h::add_note))
        .route("/api/orders/{id}/others-info", get(h::others_info))
        .route(
            "/api/orders/{id}/remaining-fulfillment",
            get(h::remaining_fulfillment),
        )
        .route("/api/orders/{id}/restore", post(h::restore_order))
        .route(
            "/api/orders/{id}/rotate-view-token",
            post(h::rotate_view_token),
        )
        .route(
            "/api/orders/{id}/staff-partial-return",
            post(hp::staff_partial_return),
        )
        .route(
            "/api/orders/{id}/submit-payment-proof",
            post(h::submit_payment_proof),
        )
        .route("/api/orders/{id}/trash", post(h::trash_order))
        .route("/api/orders/{id}/verify-payment", post(h::verify_payment))
        .route(
            "/api/orders/backfill-view-tokens",
            post(h::backfill_view_tokens),
        )
        .route("/api/orders/bulk", post(h::bulk_orders))
        .route("/api/orders/bulk/assign", post(h::bulk_assign))
        .route("/api/orders/bulk/dispatch", post(hp::bulk_dispatch))
        .route("/api/orders/bulk/status", post(h::bulk_status))
        .route("/api/orders/my", get(h::my_orders))
        .route("/api/orders/my/{p1}", get(h::my_order_by_id))
        .route("/api/orders/public/{p1}", get(h::public_by_reference))
        .route(
            "/api/orders/public/display/{p1}",
            get(h::public_by_display_id),
        )
        .route("/api/orders/public/phone/{p1}", get(h::public_by_phone))
        .route(
            "/api/orders/public/token/{p1}",
            get(h::public_by_view_token),
        )
        .route("/api/orders/staff/list", get(hp::staff_list))
        .with_state(state)
}
