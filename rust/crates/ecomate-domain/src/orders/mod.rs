//! Orders/customers pure logic — port of Node main `69d487c`:
//! totals legs 7-13 (`orders-create-drizzle.repository.ts`), coupon
//! guards + `computeCouponPercentageExact`, DEC-13 exact money
//! (HALF_UP 2dp once; 50% of 4.27 = 2.14 pinned divergence),
//! status machine (`order-transitions.ts`), phone normalize +
//! guest coupon key (`phone-utils.ts`, coupons F27).

mod attribution;
mod create;
mod customization;
mod errors;
mod model;
mod rules;
#[cfg(test)]
mod tests;

pub use attribution::{
    ATTRIBUTION_SNAPSHOT_VERSION, AttributionInput, DEFAULT_ATTRIBUTION_WINDOW_DAYS,
    build_attribution_snapshot,
};
pub use customization::{
    PRODUCT_CUSTOMIZATION_FEATURE, ResolvedCustomization, resolve_customization,
};
pub use errors::OrderRuleError;
pub use model::{CouponState, CouponType, OrderLine, Totals, TotalsInput};
pub use rules::{
    ITEM_EDIT_BLOCKED, ITEM_EDIT_WARNING, ORDER_TRANSITIONS, can_transition, compute_totals,
    coupon_customer_key, coupon_percentage, effective_discount, normalize_phone, phone_variants,
    round_money, validate_coupon, validate_partial_amount,
};

pub use create::{
    CheckoutFieldSettings, GatewayRow, GuestCheckoutFields, PaymentOptionRow, ShippingZone,
    derive_shipping_auto_district, dhaka_date_str, display_id, guest_checkout_field_error,
    guest_payment_error, managed_availability_error, normalize_gateway_code, payment_status,
    split_name, validate_manual_item,
};
