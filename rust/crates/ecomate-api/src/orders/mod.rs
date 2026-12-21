//! Orders/customers/coupons HTTP module (Batch 2 lane B first slice).
//! Coverage + remaining routes: rust/ORDERS-COVERAGE.md.

mod dto;
mod handlers;
mod repo;

pub use dto::{CouponValidateQuery, PageQuery};
pub use handlers::{OrdersState, get_order, list_customers, list_orders, validate_coupon_handler};
