//! Orders/customers/coupons HTTP module (Batch 2 lane B first slice).
//! Coverage + remaining routes: rust/ORDERS-COVERAGE.md.

mod create;
mod create_customer;
mod create_leads;
mod create_pricing;
mod create_repo;
mod create_response;
mod create_stock;
mod create_tx;
mod create_write;
mod dto;
mod handlers;
mod repo;

pub use create::OrderActor;
pub use dto::{CouponValidateQuery, CreateOrderDto, PageQuery};
pub use handlers::{
    OrdersState, create_order_handler, get_order, list_customers, list_orders,
    validate_coupon_handler,
};
