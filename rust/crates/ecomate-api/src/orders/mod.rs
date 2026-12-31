//! Orders/customers/coupons/discounts/addresses/checkout-leads HTTP
//! module (Batch 2 lane B + 2.5 create + wave 2 write legs).
//! Coverage + remaining routes: rust/ORDERS-COVERAGE.md.

mod create;
mod create_address;
mod create_customer;
mod create_idempotency;
mod create_leads;
mod create_physical;
mod create_pricing;
mod create_repo;
mod create_response;
mod create_stock;
mod create_tx;
mod create_write;
mod dto;
mod handlers;
mod handlers_family;
mod handlers_write;
mod repo;
mod repo_list;
mod repo_write;

use std::sync::Arc;

use axum::Router;
use axum::routing::{get, patch, post, put};

pub use create::OrderActor;
pub use dto::{CouponValidateQuery, CreateOrderDto, PageQuery};
pub use handlers::{
    OrdersState, create_order_handler, get_order, list_customers, list_orders,
    validate_coupon_handler,
};

use handlers as h;
use handlers_family as f;
use handlers_write as w;
pub(crate) use handlers_write::update_order_status;

/// Orders-family router; mount under tenant middleware + guards.
pub fn router(state: Arc<OrdersState>) -> Router {
    Router::new()
        .route(
            "/api/orders",
            get(h::list_orders).post(h::create_order_handler),
        )
        .route("/api/orders/{id}", get(h::get_order))
        .route("/api/orders/{id}/status", put(w::update_order_status))
        .route("/api/customers", get(h::list_customers))
        .route(
            "/api/customers/order-summary",
            get(w::customer_order_summary),
        )
        .route("/api/customers/{id}", get(w::get_customer))
        .route("/api/customers/{id}/addresses", get(w::customer_addresses))
        .route("/api/customers/{id}/block", post(w::block_customer))
        .route("/api/customers/{id}/unblock", post(w::unblock_customer))
        .route("/api/coupons", get(w::list_coupons).post(w::create_coupon))
        .route("/api/coupons/validate", get(h::validate_coupon_handler))
        .route(
            "/api/coupons/{id}",
            put(w::update_coupon).delete(w::delete_coupon),
        )
        .route("/api/coupons/{id}/usage", get(w::coupon_usage))
        .route("/api/coupons/{id}/deactivate", post(w::deactivate_coupon))
        .route("/api/coupons/{id}/activate", post(w::activate_coupon))
        .route(
            "/api/discounts",
            get(w::list_discounts).post(w::create_discount),
        )
        .route("/api/discounts/active", get(w::active_discounts))
        .route("/api/discounts/evaluate", post(w::evaluate_discounts))
        .route(
            "/api/discounts/{id}",
            get(w::get_discount)
                .put(w::update_discount)
                .delete(w::delete_discount),
        )
        .route(
            "/api/discounts/{id}/applications",
            get(w::discount_applications),
        )
        .route(
            "/api/addresses",
            get(f::list_addresses).post(f::create_address),
        )
        .route(
            "/api/addresses/{id}",
            get(f::get_address)
                .put(f::update_address)
                .delete(f::delete_address),
        )
        .route("/api/addresses/{id}/default", patch(f::set_default_address))
        .route(
            "/api/checkout-leads",
            get(f::list_leads).post(f::create_lead),
        )
        .route("/api/checkout-leads/summary", get(f::lead_summary))
        .route(
            "/api/checkout-leads/bulk/assign",
            post(f::bulk_assign_leads),
        )
        .route(
            "/api/checkout-leads/bulk/status",
            post(f::bulk_status_leads),
        )
        .route("/api/checkout-leads/{id}", get(f::get_lead))
        .route(
            "/api/checkout-leads/{id}/status",
            patch(f::update_lead_status),
        )
        .route("/api/checkout-leads/{id}/assign", patch(f::assign_lead))
        .route("/api/checkout-leads/{id}/convert", post(f::convert_lead))
        .with_state(state)
}
