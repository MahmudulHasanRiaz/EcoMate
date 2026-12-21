//! Orders/customers pure logic — port of Node main `69d487c`:
//! - totals: `apps/backend/src/orders/orders-create-drizzle.repository.ts`
//!   legs 7-13 (subtotal = Σ price×qty + addon; discountBase =
//!   max(0, subtotal − autoDiscount); total = max(0, subtotal + shipping
//!   − autoDiscount − effectiveDiscount); free delivery when
//!   subtotal ≥ free_delivery_min > 0; partial bounds).
//! - coupon: `coupons-drizzle.repository.ts` validate/apply guard order +
//!   messages, `computeCouponPercentageExact` (cap formula, base-0 pin),
//!   flat = min(value, base); staff manual discount same clamps.
//! - money: `common/finance/money.ts` DEC-13 — exact decimal, unrounded
//!   intermediates, HALF_UP 2dp rounding ONCE per persisted field.
//!   Pinned divergence: 50% of 4.27 = 2.135 → 2.14 here (float gave 2.13).
//! - status machine: `orders/order-transitions.ts` ORDER_TRANSITIONS +
//!   item-edit blocked/warning sets (DB OrderStatus.nextStatuses is the
//!   runtime-configured copy; this is the seed/default truth).
//! - phone: `common/utils/phone-utils.ts` normalizePhone + variants;
//!   coupon customer key guest:+880… (coupons.service.ts F27).

use rust_decimal::Decimal;

/// One order line for totals computation.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct OrderLine {
    pub unit_price: Decimal,
    pub quantity: i64,
    pub addon_amount: Decimal,
}

/// Inputs to exact totals computation.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TotalsInput {
    pub lines: Vec<OrderLine>,
    pub shipping_charge: Decimal,
    pub free_delivery_min: Decimal,
    pub auto_discount: Decimal,
    pub effective_discount_monetary: Decimal,
}

/// Computed exact totals (unrounded).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Totals {
    pub subtotal: Decimal,
    pub discount_base: Decimal,
    pub shipping_charge: Decimal,
    pub total: Decimal,
}

/// Coupon/discount kind (Node: 'flat' | 'percentage').
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CouponType {
    Flat,
    Percentage,
}

/// Coupon fields the guard chain reads.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CouponState {
    pub is_active: bool,
    pub max_uses: Option<i64>,
    pub used_count: i64,
    pub expired: bool,
    pub not_yet_started: bool,
    pub min_order_value: Option<Decimal>,
    pub max_uses_per_customer: Option<i64>,
    pub customer_used_count: i64,
}
