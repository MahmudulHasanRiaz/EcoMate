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
        "+880-1712-345678",
        "880-1712-345678",
        "01712-345-678",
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
    // Bangla digits (০১২৩৪৫৬৭৮৯) fold to ASCII before validation.
    for raw in [
        "০১৭১২৩৪৫৬৭৮",
        "+৮৮০১৭১২৩৪৫৬৭৮",
        "৮৮০১৭১২৩৪৫৬৭৮",
        "১৭১২৩৪৫৬৭৮",
        "০17১২-৩৪৫ ৬৭৮",
    ] {
        assert_eq!(normalize_phone(raw).as_deref(), Some("+8801712345678"));
    }
    assert_eq!(normalize_phone("০১৭১২"), None);
    assert_eq!(normalize_phone("০২১২৩৪৫৬৭৮"), None);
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

// ---- Batch 2.5 create pure rules ----
use super::create::*;

#[test]
fn manual_item_messages() {
    assert_eq!(
        validate_manual_item(Some("  "), false, false, 1, d("10"), None),
        Err("A manual item needs a name.")
    );
    assert_eq!(
        validate_manual_item(Some("x"), true, false, 1, d("10"), None),
        Err("A manual item cannot also reference a product, variant, or combo.")
    );
    assert_eq!(
        validate_manual_item(Some("x"), false, true, 1, d("10"), None),
        Err("Manual items do not support customization.")
    );
    assert_eq!(
        validate_manual_item(Some("x"), false, false, 0, d("10"), None),
        Err("A manual item quantity must be a positive integer.")
    );
    assert_eq!(
        validate_manual_item(Some(" x "), false, false, 1, d("10"), Some(d("5"))),
        Ok("x".to_string())
    );
}

#[test]
fn guest_checkout_fields() {
    let s = CheckoutFieldSettings {
        district_required: true,
        thana_required: false,
        email_required: true,
    };
    let base = GuestCheckoutFields {
        guest_name: Some("A"),
        guest_phone: Some("+8801"),
        address_line: Some("Road 1"),
        ..Default::default()
    };
    assert_eq!(
        guest_checkout_field_error(&base, s),
        Some("District is required")
    );
    let ok = GuestCheckoutFields {
        district: Some("Dhaka"),
        guest_email: Some("a@b.c"),
        ..base.clone()
    };
    assert_eq!(guest_checkout_field_error(&ok, s), None);
    let cust = GuestCheckoutFields {
        is_customer: true,
        address_line: Some("R"),
        district: Some("Dhaka"),
        guest_email: Some("a@b.c"),
        ..Default::default()
    };
    assert_eq!(guest_checkout_field_error(&cust, s), None);
}

#[test]
fn guest_payment_rules() {
    let opts = vec![PaymentOptionRow {
        kind: "FULL_PAYMENT".into(),
        enabled: false,
    }];
    let gws = vec![GatewayRow {
        code: "cash".into(),
        enabled: true,
        payment_option_type: "CASH_ON_DELIVERY".into(),
    }];
    assert_eq!(guest_payment_error(None, None, &opts, &gws), None);
    assert_eq!(
        guest_payment_error(Some("FULL_PAYMENT"), None, &opts, &gws),
        Some("Selected payment option is not available")
    );
    assert_eq!(
        guest_payment_error(Some("PARTIAL_PAYMENT"), None, &opts, &gws),
        Some("A payment gateway is required for online payment")
    );
    assert_eq!(guest_payment_error(None, Some("cod"), &opts, &gws), None);
    assert_eq!(
        guest_payment_error(None, Some("bkash"), &opts, &gws),
        Some("Selected payment gateway is not available")
    );
}

#[test]
fn shipping_derivation() {
    let zones = vec![
        ShippingZone {
            kind: "custom_amount".into(),
            amount: Some(d("120")),
            districts: vec!["Dhaka".into()],
        },
        ShippingZone {
            kind: "no_delivery".into(),
            amount: None,
            districts: vec!["Bandarban".into()],
        },
    ];
    let dc = vec![("Khulna".to_string(), d("90"))];
    assert_eq!(
        derive_shipping_auto_district(d("60"), d("0"), &zones, &dc, false, Some("Dhaka"), d("100")),
        Ok(d("120"))
    );
    assert_eq!(
        derive_shipping_auto_district(
            d("60"),
            d("0"),
            &zones,
            &dc,
            false,
            Some("Khulna"),
            d("100")
        ),
        Ok(d("90"))
    );
    assert_eq!(
        derive_shipping_auto_district(d("60"), d("0"), &zones, &dc, false, None, d("100")),
        Ok(d("120"))
    );
    assert_eq!(
        derive_shipping_auto_district(
            d("60"),
            d("0"),
            &zones,
            &dc,
            false,
            Some("Bandarban"),
            d("100")
        ),
        Err("Delivery is not available for your area")
    );
    assert_eq!(
        derive_shipping_auto_district(
            d("60"),
            d("1000"),
            &zones,
            &dc,
            false,
            Some("Dhaka"),
            d("1000")
        ),
        Ok(d("0"))
    );
    assert_eq!(
        derive_shipping_auto_district(d("60"), d("0"), &zones, &dc, true, Some("Sylhet"), d("100")),
        Err("Invalid district charges configuration")
    );
}

#[test]
fn payment_status_and_display_id() {
    assert_eq!(
        payment_status(Some("CASH_ON_DELIVERY"), false, None, d("100")),
        "UNPAID"
    );
    assert_eq!(
        payment_status(Some("PARTIAL_PAYMENT"), true, Some(d("100")), d("100")),
        "PAID"
    );
    assert_eq!(
        payment_status(Some("PARTIAL_PAYMENT"), true, Some(d("40")), d("100")),
        "PARTIAL_PAID"
    );
    assert_eq!(
        payment_status(Some("PARTIAL_PAYMENT"), false, Some(d("40")), d("100")),
        "PAYMENT_PENDING"
    );
    assert_eq!(
        payment_status(Some("FULL_PAYMENT"), false, None, d("100")),
        "PAYMENT_PENDING"
    );
    assert_eq!(display_id("261222", 7), "ORD-261222-0007");
    // 2026-12-22T02:58+06 = 2026-12-21T20:58Z
    assert_eq!(dhaka_date_str(1_797_912_000), "261222");
    assert_eq!(
        split_name("Md Rahim Uddin"),
        ("Md".into(), "Rahim Uddin".into())
    );
}

#[test]
fn availability_guard_messages() {
    assert_eq!(
        managed_availability_error("Shoe", Some("ALWAYS_IN_STOCK"), 0, 0, 5),
        None
    );
    assert_eq!(
        managed_availability_error("Shoe", Some("MANAGED_STOCK"), 3, 3, 1),
        Some("Product \"Shoe\" is out of stock and cannot be ordered".to_string())
    );
    assert_eq!(
        managed_availability_error("Shoe", Some("MANAGED_STOCK"), 5, 2, 4),
        Some("Only 3 unit(s) of \"Shoe\" are in stock (requested 4)".to_string())
    );
    assert_eq!(
        managed_availability_error("Shoe", Some("MANAGED_STOCK"), 5, 2, 3),
        None
    );
}
