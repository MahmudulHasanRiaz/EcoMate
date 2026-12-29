//! Business rules: totals, coupon, phone, status machine.
//! Evidence: see module doc in mod.rs.

use rust_decimal::{Decimal, RoundingStrategy};

use super::model::{CouponState, CouponType, Totals, TotalsInput};

pub fn round_money(v: Decimal) -> Decimal {
    v.round_dp_with_strategy(2, RoundingStrategy::MidpointAwayFromZero)
}

fn zero() -> Decimal {
    Decimal::ZERO
}
fn max0(v: Decimal) -> Decimal {
    if v < zero() { zero() } else { v }
}

pub fn compute_totals(input: &TotalsInput) -> Totals {
    let subtotal: Decimal = input
        .lines
        .iter()
        .map(|l| l.unit_price * Decimal::from(l.quantity) + l.addon_amount)
        .sum();
    let shipping = if input.free_delivery_min > zero() && subtotal >= input.free_delivery_min {
        zero()
    } else {
        input.shipping_charge
    };
    let discount_base = max0(subtotal - input.auto_discount);
    let total = max0(subtotal + shipping - input.auto_discount - input.effective_discount_monetary);
    Totals {
        subtotal,
        discount_base,
        shipping_charge: shipping,
        total,
    }
}

/// Node leg 13: partial amount must be > 0 and ≤ final total.
pub fn validate_partial_amount(partial: Decimal, total: Decimal) -> Result<(), &'static str> {
    if partial <= zero() || partial > total {
        Err("Partial payment amount must be greater than 0 and not exceed the order total")
    } else {
        Ok(())
    }
}

/// computeCouponPercentageExact: stored percent keeps Prisma formula
/// min(raw, cap/base×100); monetary exact + cap-clamped; base 0 + cap
/// pins percent = raw, monetary 0 (no div-by-zero).
pub fn coupon_percentage(
    raw_value: Decimal,
    percentage_cap: Option<Decimal>,
    discount_base: Decimal,
) -> (Decimal, Decimal) {
    let hundred = Decimal::from(100);
    let percent = match percentage_cap {
        Some(cap) => {
            if discount_base.is_zero() {
                raw_value
            } else {
                raw_value.min(cap / discount_base * hundred)
            }
        }
        None => raw_value.max(zero()).min(hundred),
    };
    let mut monetary = discount_base * percent / hundred;
    if let Some(cap) = percentage_cap {
        monetary = monetary.min(cap);
    }
    (percent, monetary)
}

/// Effective discount (stored value, type, monetary) for coupon or staff
/// manual discount — same clamps both paths in Node.
pub fn effective_discount(
    kind: CouponType,
    raw_value: Decimal,
    percentage_cap: Option<Decimal>,
    discount_base: Decimal,
) -> (Decimal, Decimal) {
    match kind {
        CouponType::Percentage => coupon_percentage(raw_value, percentage_cap, discount_base),
        CouponType::Flat => {
            let v = raw_value.max(zero()).min(discount_base);
            (v, v)
        }
    }
}

pub fn validate_coupon(state: &CouponState, subtotal: Option<Decimal>) -> Result<(), String> {
    if !state.is_active {
        return Err("Coupon is no longer active".into());
    }
    if let Some(m) = state.max_uses
        && state.used_count >= m
    {
        return Err("Coupon usage limit reached".into());
    }
    if state.expired {
        return Err("Coupon has expired".into());
    }
    if state.not_yet_started {
        return Err("Coupon is not yet active".into());
    }
    if let (Some(min), Some(sub)) = (state.min_order_value, subtotal)
        && sub < min
    {
        return Err(format!(
            "Minimum order value of {} required for this coupon",
            min.normalize()
        ));
    }
    if let Some(m) = state.max_uses_per_customer
        && state.customer_used_count >= m
    {
        return Err("You have reached the usage limit for this coupon".into());
    }
    Ok(())
}

/// normalizePhone port: BD mobile → +8801XXXXXXXXX, else None.
/// Bangla digits (০১৭…) fold to ASCII first — customers type them
/// routinely and ASCII-only filtering would drop the whole number.
pub fn normalize_phone(input: &str) -> Option<String> {
    let folded = ecomate_core::phone::fold_bangla_digits(input);
    let cleaned: String = folded
        .chars()
        .filter(|c| c.is_ascii_digit() || *c == '+')
        .collect();
    let digits = if cleaned.starts_with("+8801") && cleaned.len() == 14 {
        cleaned[1..].to_string()
    } else if cleaned.starts_with("8801") && cleaned.len() == 13 {
        cleaned.clone()
    } else if cleaned.starts_with("01") && cleaned.len() == 11 {
        format!("880{}", &cleaned[1..])
    } else if cleaned.starts_with('1')
        && cleaned.len() == 10
        && cleaned[1..2].chars().all(|c| ('3'..='9').contains(&c))
    {
        format!("880{cleaned}")
    } else {
        return None;
    };
    if digits.len() != 13 || !digits.starts_with("8801") {
        return None;
    }
    Some(format!("+{digits}"))
}

pub fn phone_variants(input: &str) -> Vec<String> {
    match normalize_phone(input) {
        None => Vec::new(),
        Some(n) => vec![n.clone(), n[1..].to_string(), format!("0{}", &n[4..])],
    }
}

/// F27: logged-in id, else guest:+880…, else None (cap cannot apply).
pub fn coupon_customer_key(user_id: Option<&str>, phone: Option<&str>) -> Option<String> {
    if let Some(id) = user_id.filter(|s| !s.is_empty()) {
        return Some(id.to_string());
    }
    phone
        .and_then(normalize_phone)
        .map(|n| format!("guest:{n}"))
}

pub const ORDER_TRANSITIONS: &[(&str, &[&str])] = &[
    (
        "Pending",
        &[
            "Payment Pending",
            "Hold",
            "Recall",
            "No Response",
            "Confirmed",
            "Cancelled",
        ],
    ),
    (
        "Payment Pending",
        &[
            "Payment Verifying",
            "Hold",
            "Recall",
            "No Response",
            "Confirmed",
            "Cancelled",
        ],
    ),
    (
        "Payment Verifying",
        &["Confirmed", "Hold", "Recall", "No Response", "Cancelled"],
    ),
    (
        "Recall",
        &[
            "Pending",
            "Payment Pending",
            "Payment Verifying",
            "Hold",
            "No Response",
            "Confirmed",
            "Cancelled",
        ],
    ),
    (
        "No Response",
        &[
            "Pending",
            "Payment Pending",
            "Payment Verifying",
            "Hold",
            "Recall",
            "Confirmed",
            "Cancelled",
        ],
    ),
    (
        "Hold",
        &["Pending", "Recall", "No Response", "Confirmed", "Cancelled"],
    ),
    (
        "Confirmed",
        &["Hold", "Packed", "Packing Hold", "Cancelled", "Delivered"],
    ),
    ("Packed", &["Shipping", "Packing Hold", "Cancelled"]),
    ("Packing Hold", &["Packed", "Cancelled"]),
    (
        "Shipping",
        &["Delivered", "Partial", "Return Pending", "Cancelled"],
    ),
    ("Delivered", &["Return Pending"]),
    ("Partial", &["Return Pending"]),
    ("Return Pending", &["Returned", "Damaged"]),
    ("Returned", &["Damaged"]),
    ("Cancelled", &["Hold", "Confirmed"]),
    ("Damaged", &[]),
];

pub fn can_transition(from: &str, to: &str) -> bool {
    ORDER_TRANSITIONS
        .iter()
        .find(|(s, _)| *s == from)
        .is_some_and(|(_, next)| next.contains(&to))
}

pub const ITEM_EDIT_BLOCKED: &[&str] = &[
    "Shipping",
    "Delivered",
    "Partial",
    "Return Pending",
    "Returned",
    "Damaged",
];
pub const ITEM_EDIT_WARNING: &[&str] = &["Packed", "Packing Hold"];
