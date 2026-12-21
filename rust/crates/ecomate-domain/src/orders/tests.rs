use rust_decimal::Decimal;

use super::model::*;
use super::rules::*;
use std::str::FromStr;

fn d(s: &str) -> Decimal {
    Decimal::from_str(s).unwrap_or(Decimal::ZERO)
}
fn line(price: &str, qty: i64, addon: &str) -> OrderLine {
    OrderLine {
        unit_price: d(price),
        quantity: qty,
        addon_amount: d(addon),
    }
}

#[test]
fn totals_basic_cod() {
    let t = compute_totals(&TotalsInput {
        lines: vec![line("500.00", 2, "0"), line("199.50", 1, "50.00")],
        shipping_charge: d("80"),
        free_delivery_min: d("0"),
        auto_discount: d("0"),
        effective_discount_monetary: d("0"),
    });
    assert_eq!(t.subtotal, d("1249.50"));
    assert_eq!(t.total, d("1329.50"));
}

#[test]
fn totals_free_delivery_boundary() {
    let mk = |price: &str| {
        compute_totals(&TotalsInput {
            lines: vec![line(price, 1, "0")],
            shipping_charge: d("80"),
            free_delivery_min: d("1000"),
            auto_discount: d("0"),
            effective_discount_monetary: d("0"),
        })
    };
    assert_eq!(mk("999.99").shipping_charge, d("80"));
    assert_eq!(mk("1000.00").shipping_charge, d("0"));
    assert_eq!(mk("1000.00").total, d("1000"));
}

#[test]
fn totals_discounts_floor_at_zero() {
    let t = compute_totals(&TotalsInput {
        lines: vec![line("100", 1, "0")],
        shipping_charge: d("60"),
        free_delivery_min: d("0"),
        auto_discount: d("90"),
        effective_discount_monetary: d("50"),
    });
    assert_eq!(t.discount_base, d("10"));
    assert_eq!(t.total, d("20"));
    let t2 = compute_totals(&TotalsInput {
        lines: vec![line("100", 1, "0")],
        shipping_charge: d("0"),
        free_delivery_min: d("0"),
        auto_discount: d("150"),
        effective_discount_monetary: d("50"),
    });
    assert_eq!(t2.discount_base, d("0"));
    assert_eq!(t2.total, d("0"));
}

#[test]
fn rounding_half_up_pinned_divergence() {
    // 50% of 4.27 = 2.135 exactly -> HALF_UP 2.14 (float gave 2.13)
    let (_, monetary) = coupon_percentage(d("50"), None, d("4.27"));
    assert_eq!(round_money(monetary), d("2.14"));
    assert_eq!(round_money(d("2.125")), d("2.13"));
    assert_eq!(round_money(d("2.124")), d("2.12"));
    assert_eq!(round_money(d("0.005")), d("0.01"));
    assert_eq!(round_money(d("999.995")), d("1000.00"));
}

#[test]
fn coupon_percentage_cap_and_base_zero() {
    let (pct, mon) = coupon_percentage(d("50"), Some(d("200")), d("1000"));
    assert_eq!(mon, d("200"));
    assert_eq!(pct, d("20"));
    let (pct, mon) = coupon_percentage(d("50"), Some(d("200")), d("0"));
    assert_eq!(pct, d("50"));
    assert_eq!(mon, d("0"));
    let (pct, mon) = coupon_percentage(d("150"), None, d("100"));
    assert_eq!(pct, d("100"));
    assert_eq!(mon, d("100"));
}

#[test]
fn coupon_flat_clamped_to_base() {
    let (v, mon) = effective_discount(CouponType::Flat, d("500"), None, d("300"));
    assert_eq!(v, d("300"));
    assert_eq!(mon, d("300"));
}

#[test]
fn coupon_guard_order_messages() {
    let base = CouponState {
        is_active: true,
        max_uses: None,
        used_count: 0,
        expired: false,
        not_yet_started: false,
        min_order_value: None,
        max_uses_per_customer: None,
        customer_used_count: 0,
    };
    assert!(validate_coupon(&base, None).is_ok());
    let mut s = base.clone();
    s.is_active = false;
    s.expired = true;
    assert_eq!(
        validate_coupon(&s, None).err().as_deref(),
        Some("Coupon is no longer active")
    );
    let mut s = base.clone();
    s.max_uses = Some(5);
    s.used_count = 5;
    assert_eq!(
        validate_coupon(&s, None).err().as_deref(),
        Some("Coupon usage limit reached")
    );
    let mut s = base.clone();
    s.min_order_value = Some(d("1000"));
    assert_eq!(
        validate_coupon(&s, Some(d("999.99"))).err().as_deref(),
        Some("Minimum order value of 1000 required for this coupon")
    );
    let mut s = base;
    s.max_uses_per_customer = Some(1);
    s.customer_used_count = 1;
    assert_eq!(
        validate_coupon(&s, None).err().as_deref(),
        Some("You have reached the usage limit for this coupon")
    );
}

#[test]
fn partial_bounds() {
    assert!(validate_partial_amount(d("0.01"), d("100")).is_ok());
    assert!(validate_partial_amount(d("100"), d("100")).is_ok());
    assert!(validate_partial_amount(d("0"), d("100")).is_err());
    assert!(validate_partial_amount(d("100.01"), d("100")).is_err());
}

#[test]
fn phone_normalize_and_key() {
    for raw in [
        "01712345678",
        "+8801712345678",
        "8801712345678",
        "1712345678",
        "+880 1712-345678",
    ] {
        assert_eq!(normalize_phone(raw).as_deref(), Some("+8801712345678"));
    }
    // Node parity: national form checks only 01 prefix (no 3-9 gate),
    // so 012... normalizes — pinned, not "fixed".
    assert_eq!(
        normalize_phone("01212345678").as_deref(),
        Some("+8801212345678")
    );
    assert_eq!(normalize_phone("12345"), None);
    assert_eq!(
        phone_variants("01712345678"),
        vec!["+8801712345678", "8801712345678", "01712345678"]
    );
    assert_eq!(
        coupon_customer_key(None, Some("01712345678")).as_deref(),
        Some("guest:+8801712345678")
    );
    assert_eq!(
        coupon_customer_key(Some("u1"), Some("01712345678")).as_deref(),
        Some("u1")
    );
    assert_eq!(coupon_customer_key(None, None), None);
}

#[test]
fn status_machine() {
    assert!(can_transition("Pending", "Confirmed"));
    assert!(can_transition("Confirmed", "Delivered"));
    assert!(can_transition("Cancelled", "Confirmed"));
    assert!(!can_transition("Partial", "Delivered"));
    assert!(!can_transition("Delivered", "Cancelled"));
    assert!(!can_transition("Damaged", "Pending"));
    assert!(!can_transition("Confirmed", "Shipping"));
    assert!(ITEM_EDIT_BLOCKED.contains(&"Shipping"));
    assert!(!ITEM_EDIT_BLOCKED.contains(&"Cancelled"));
}
