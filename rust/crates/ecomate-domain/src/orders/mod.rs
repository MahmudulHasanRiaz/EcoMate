//! Orders/customers pure logic — port of Node main `69d487c`:
//! totals legs 7-13 (`orders-create-drizzle.repository.ts`), coupon
//! guards + `computeCouponPercentageExact`, DEC-13 exact money
//! (HALF_UP 2dp once; 50% of 4.27 = 2.14 pinned divergence),
//! status machine (`order-transitions.ts`), phone normalize +
//! guest coupon key (`phone-utils.ts`, coupons F27).

mod errors;
mod model;
mod rules;
#[cfg(test)]
mod tests;

pub use errors::OrderRuleError;
pub use model::{CouponState, CouponType, OrderLine, Totals, TotalsInput};
pub use rules::{
    ITEM_EDIT_BLOCKED, ITEM_EDIT_WARNING, ORDER_TRANSITIONS, can_transition, compute_totals,
    coupon_customer_key, coupon_percentage, effective_discount, normalize_phone, phone_variants,
    round_money, validate_coupon, validate_partial_amount,
};
