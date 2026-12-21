//! Golden tests from Node evidence (main 69d487c).

#![allow(clippy::panic, clippy::expect_used, clippy::unwrap_used)]

use super::model::*;
use super::rules::*;
use rust_decimal::Decimal;
use std::collections::BTreeMap;
use std::str::FromStr;
use time::macros::datetime;

fn dec(s: &str) -> Decimal {
    Decimal::from_str(s).unwrap()
}

#[test]
fn interval_clamps_month_end() {
    let jan31 = datetime!(2026-01-31 10:00:00 UTC);
    assert_eq!(
        add_interval(jan31, BillingInterval::Monthly, None),
        datetime!(2026-02-28 10:00:00 UTC)
    );
    assert_eq!(
        add_interval(jan31, BillingInterval::Yearly, None),
        datetime!(2027-01-31 10:00:00 UTC)
    );
    assert_eq!(add_interval(jan31, BillingInterval::OneTime, None), jan31);
    assert_eq!(
        add_interval(jan31, BillingInterval::Custom, Some(0)),
        datetime!(2026-02-01 10:00:00 UTC)
    );
    assert_eq!(whole_days_between(jan31, jan31), 0);
}

#[test]
fn invoice_totals_exact_with_nontaxable() {
    // 999.00 plan + 300.00 deposit top-up (non-taxable), 5% tax.
    let lines = vec![
        InvoiceLine {
            description: "plan".into(),
            quantity: 1,
            unit_price: 99_900,
        },
        InvoiceLine {
            description: "deposit".into(),
            quantity: 1,
            unit_price: 30_000,
        },
    ];
    let t = invoice_totals(&lines, 0, 30_000, dec("5"));
    assert_eq!(t.subtotal, 129_900);
    assert_eq!(t.tax, 4_995);
    assert_eq!(t.total, 134_895);
    // Discount clamped, total never negative.
    let t2 = invoice_totals(&lines, 999_999, 0, dec("5"));
    assert_eq!(t2.discount, 129_900);
    assert_eq!(t2.total, 0);
}

#[test]
fn settle_partial_overpay_and_zero_coupon() {
    let partial = invoice_balance(99_900, &[50_000], &[]);
    assert_eq!(partial.remaining, 49_900);
    assert_eq!(
        settle(InvoiceStatus::Open, &partial),
        (InvoiceStatus::Open, false)
    );
    let over = invoice_balance(99_900, &[120_000], &[]);
    assert_eq!(over.overpayment_credit, 20_100);
    assert_eq!(
        settle(InvoiceStatus::Open, &over),
        (InvoiceStatus::Paid, true)
    );
    // 100% coupon zeroes a 999 invoice: auto-approve activation.
    let discount = coupon_discount(CouponKind::Percent, dec("100"), 99_900);
    assert_eq!(discount, 99_900);
    let zero = invoice_balance(99_900 - discount, &[], &[]);
    assert_eq!(
        settle(InvoiceStatus::Open, &zero),
        (InvoiceStatus::Paid, true)
    );
    assert_eq!(
        activation_after_settle(SubscriptionStatus::PaymentPending, InvoiceStatus::Paid),
        SubscriptionStatus::Active
    );
    assert_eq!(
        activation_after_settle(SubscriptionStatus::PaymentPending, InvoiceStatus::Open),
        SubscriptionStatus::PaymentPending
    );
    // Percent rounding HALF_UP once: 50% of 4.27 = 2.14 (float 2.13).
    assert_eq!(coupon_discount(CouponKind::Percent, dec("50"), 427), 214);
}

#[test]
fn coupon_validation_node_messages() {
    assert!(
        validate_coupon(
            " own100 ",
            CouponKind::Percent,
            dec("100"),
            CouponDuration::Once,
            None
        )
        .is_ok_and(|c| c == "OWN100")
    );
    assert!(
        validate_coupon(
            "X",
            CouponKind::Percent,
            dec("101"),
            CouponDuration::Once,
            None
        )
        .is_err()
    );
    assert!(
        validate_coupon(
            "X",
            CouponKind::Fixed,
            dec("10"),
            CouponDuration::Months,
            None
        )
        .is_err()
    );
}

#[test]
fn proof_review_only_from_pending() {
    assert_eq!(
        review_proof(ProofStatus::Pending, true).unwrap(),
        ProofStatus::Approved
    );
    assert!(review_proof(ProofStatus::Approved, true).is_err());
    assert!(review_proof(ProofStatus::Rejected, false).is_err());
    assert!(SubscriptionStatus::PaymentPending.whole_tenant_gated());
    assert!(!SubscriptionStatus::PastDue.whole_tenant_gated());
}

#[test]
fn trusted_postpaid_node_examples() {
    // Enable 900 held/peak; bill 1200 -> pay 1200 + 300 top-up.
    let r = trusted_month_end(120_000, 90_000, 90_000, 0);
    assert_eq!(
        (r.required_deposit, r.deposit_top_up_due, r.total_due),
        (120_000, 30_000, 150_000)
    );
    // Bill 800 -> no top-up. Bill 1500 -> +300. Unpaid due not double-charged.
    assert_eq!(
        trusted_month_end(80_000, 120_000, 120_000, 0).deposit_top_up_due,
        0
    );
    assert_eq!(
        trusted_month_end(150_000, 120_000, 120_000, 0).total_due,
        180_000
    );
    assert_eq!(
        trusted_month_end(150_000, 120_000, 120_000, 30_000).deposit_top_up_due,
        0
    );
}

#[test]
fn ceilings_and_blocking_never_pause_revenue() {
    let c = financial_ceilings(0, 1_500_000).unwrap();
    assert_eq!(c.soft, 1_700_000);
    assert_eq!(c.hard, 2_500_000);
    assert_eq!(ceiling_state(1_700_000, &c).unwrap(), CeilingState::Soft);
    assert!(financial_ceilings(-1, 0).is_err());
    let now = datetime!(2026-12-22 00:00:00 UTC);
    let areas = blocked_areas(
        SubscriptionStatus::PastDue,
        false,
        Some(datetime!(2026-12-21 00:00:00 UTC)),
        &["orders", "storefront_checkout", "pos", "bogus"],
        now,
    );
    assert_eq!(areas, vec!["pos"]);
    // In grace: nothing blocked. Active: never area-blocked.
    assert!(
        blocked_areas(
            SubscriptionStatus::PastDue,
            false,
            Some(datetime!(2026-12-23 00:00:00 UTC)),
            &["pos"],
            now
        )
        .is_empty()
    );
    assert!(blocked_areas(SubscriptionStatus::Active, true, None, &["pos"], now).is_empty());
}

#[test]
fn pricing_engine_metered_addon_limit() {
    let mut usage = BTreeMap::new();
    usage.insert("orders".to_string(), dec("1500.9"));
    let mut held = BTreeMap::new();
    held.insert("staff_users".to_string(), 7);
    let input = EngineInput {
        plan_name: "Growth".into(),
        interval_label: "monthly".into(),
        period_label: "Dec".into(),
        plan_period_days: dec("30"),
        base_fee: 249_900,
        metering: Some(Metering {
            metric: "orders".into(),
            included: dec("500"),
            rate_per_unit: dec("1.5"),
            minimum_monthly: Some(10_000),
        }),
        meters: vec![],
        feature_prices: vec![],
        priced_limits: vec![PricedLimit {
            limit_key: "staff_users".into(),
            included: 5,
            unit_price: 19_900,
        }],
        add_ons: vec![ResolvedAddOn {
            name: "Inbox".into(),
            base_fee: 99_900,
            features: vec!["inbox".into()],
            period: Some(FeaturePeriod::Monthly),
            period_days: None,
            included_in_package: false,
            price_overridden: false,
            metering: None,
        }],
        usage,
        held_limits: held,
        minimum_factor: Decimal::ONE,
    };
    let (lines, total) = compute_pricing(&input).unwrap();
    // base 249900 + metered (1500-500)*1.5=150000 + addon 99900 + seats 2*19900
    assert_eq!(total, 249_900 + 150_000 + 99_900 + 39_800);
    assert_eq!(lines.iter().map(|l| l.amount).sum::<i128>(), total);
    // Missing usage reading fails closed.
    let mut bad = input.clone();
    bad.usage.clear();
    assert!(compute_pricing(&bad).is_err());
    // Included-in-package add-on never charges; tenant override beats it.
    let mut inc = input.clone();
    inc.add_ons[0].included_in_package = true;
    assert_eq!(compute_pricing(&inc).unwrap().1, total - 99_900);
    inc.add_ons[0].price_overridden = true;
    assert_eq!(compute_pricing(&inc).unwrap().1, total);
}

#[test]
fn fee_conversion_same_period_exact() {
    assert_eq!(
        fee_for_plan_period(99_900, FeaturePeriod::Monthly, None, dec("28")),
        99_900
    );
    assert_eq!(
        fee_for_plan_period(99_900, FeaturePeriod::OneTime, None, dec("30")),
        0
    );
    // Yearly 11988.00 on monthly plan: 1198800 * 30 / 365.25 = 98464.07..
    assert_eq!(
        fee_for_plan_period(1_198_800, FeaturePeriod::Yearly, None, dec("30")),
        98_464
    );
}

#[test]
fn provisioning_saga_and_rollback_guard() {
    let mut step = None;
    let mut seen = Vec::new();
    while let Some(s) = next_provision_step(step) {
        seen.push(s);
        step = Some(s);
    }
    assert_eq!(seen.len(), 6);
    assert_eq!(seen[5], ProvisionStep::Ready);
    assert!(rollback_allowed(false).is_ok());
    assert!(rollback_allowed(true).is_err());
    assert_eq!(apply_open_credit(50_000, 30_000), (30_000, 20_000));
}
