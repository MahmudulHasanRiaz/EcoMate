//! Golden tests: rounding boundaries + Node-pinned semantics.
#![allow(clippy::panic, clippy::expect_used, clippy::unwrap_used)]

use rust_decimal::Decimal;
use std::collections::HashSet;
use std::str::FromStr;

use super::model::*;
use super::rules::*;

fn dec(s: &str) -> Decimal {
    Decimal::from_str(s).unwrap()
}

fn pct(amount: &str) -> CommissionRule {
    CommissionRule {
        amount_type: AmountType::Percentage,
        amount: dec(amount),
        value_basis: ValueBasis::OrderTotal,
        min_order_amount: None,
        cap_per_order: None,
    }
}

#[test]
fn commission_percent_half_up_boundary() {
    // 50% of 4.27 = 2.135 -> HALF_UP 2.14 (float would give 2.13)
    let r = calculate_commission(&pct("50"), dec("4.27"), dec("4.27")).unwrap();
    assert_eq!(r.amount_poisha, 214);
    // 2.5% of 100.10 = 2.5025 -> 2.50
    let r = calculate_commission(&pct("2.5"), dec("100.10"), dec("0")).unwrap();
    assert_eq!(r.amount_poisha, 250);
    // 0.005 taka fixed rounds up to 1 poisha, qualifies
    let mut rule = pct("0");
    rule.amount_type = AmountType::Fixed;
    rule.amount = dec("0.005");
    assert_eq!(
        calculate_commission(&rule, dec("10"), dec("10"))
            .unwrap()
            .amount_poisha,
        1
    );
    // 0.004 rounds to zero -> null
    rule.amount = dec("0.004");
    assert!(calculate_commission(&rule, dec("10"), dec("10")).is_none());
}

#[test]
fn commission_min_gate_cap_basis() {
    let mut rule = pct("10");
    rule.min_order_amount = Some(dec("500"));
    assert!(calculate_commission(&rule, dec("499.99"), dec("0")).is_none());
    assert!(calculate_commission(&rule, dec("500"), dec("0")).is_some());
    rule.cap_per_order = Some(dec("30"));
    let r = calculate_commission(&rule, dec("1000"), dec("0")).unwrap();
    assert_eq!((r.amount_poisha, r.cap_applied), (3000, true));
    // cap exactly equal: not applied (Node gt, not gte)
    let r = calculate_commission(&rule, dec("300"), dec("0"));
    assert!(r.is_none()); // below min gate
    rule.min_order_amount = None;
    let r = calculate_commission(&rule, dec("300"), dec("0")).unwrap();
    assert_eq!((r.amount_poisha, r.cap_applied), (3000, false));
    // subtotal basis excludes shipping
    rule.cap_per_order = None;
    rule.value_basis = ValueBasis::parse("subtotal");
    let r = calculate_commission(&rule, dec("1100"), dec("1000")).unwrap();
    assert_eq!(r.amount_poisha, 10_000);
    assert_eq!(ValueBasis::parse("anything"), ValueBasis::OrderTotal);
}

#[test]
fn threshold_and_period_keys() {
    assert_eq!(threshold_qualifies(50, 49), (false, 50));
    assert_eq!(threshold_qualifies(50, 50), (true, 51));
    // 2026-12-22T00:30+06 = 2026-12-21T18:30Z
    let ts = 1_797_000_000; // placeholder replaced below
    let _ = ts;
    // Use known: 2024-01-01T00:00Z = 1704067200; Dhaka = 06:00 same day (Mon)
    assert_eq!(
        period_key(ThresholdPeriod::Daily, 1_704_067_200),
        "2024-01-01"
    );
    assert_eq!(
        period_key(ThresholdPeriod::Weekly, 1_704_067_200),
        "2024-W01"
    );
    assert_eq!(
        period_key(ThresholdPeriod::Monthly, 1_704_067_200),
        "2024-01"
    );
    assert_eq!(period_key(ThresholdPeriod::Yearly, 1_704_067_200), "2024");
    // 2023-12-31T19:00Z = 2024-01-01T01:00 Dhaka
    assert_eq!(
        period_key(ThresholdPeriod::Daily, 1_704_049_200),
        "2024-01-01"
    );
    // 2021-01-01 (Fri) ISO week 2020-W53; Dhaka same date at 06:00
    assert_eq!(
        period_key(ThresholdPeriod::Weekly, 1_609_459_200),
        "2020-W53"
    );
}

fn payment(amount: i128, gateway: &str, status: &str, credit: i128) -> PaymentFact {
    PaymentFact {
        amount_poisha: amount,
        gateway_code: gateway.into(),
        status: status.into(),
        applied_credit_poisha: credit,
    }
}

#[test]
fn expected_cod_matrix() {
    let base = ExpectedCodOrder {
        payment_option_type: Some("CASH_ON_DELIVERY".into()),
        payment_status: Some("PAYMENT_PENDING".into()),
        trashed: false,
        status_name: Some("Delivered".into()),
        courier_status: Some("delivered".into()),
        total_poisha: 100_000,
        payments: vec![],
    };
    assert_eq!(
        expected_cod(&base).source,
        ExpectedCodSource::OrderTotalFallback
    );
    assert_eq!(expected_cod(&base).value_poisha, 100_000);
    let mut o = base.clone();
    o.payment_status = Some("PAID".into());
    assert_eq!(expected_cod(&o).value_poisha, 0); // row-less PAID
    o = base.clone();
    o.courier_status = Some("delivered_approval_pending".into());
    assert_eq!(expected_cod(&o).source, ExpectedCodSource::NotCod);
    o = base.clone();
    o.courier_status = Some("exceptional".into());
    assert_eq!(expected_cod(&o).value_poisha, 0);
    o = base.clone();
    o.status_name = Some("Cancelled".into());
    assert_eq!(expected_cod(&o).value_poisha, 0);
    o = base.clone();
    o.payments = vec![
        payment(20_000, "bkash", "PAID", 5_000),
        payment(80_000, "courier_settlement", "PAID", 0), // excluded
        payment(10_000, "cash", "PENDING", 0),            // excluded
    ];
    assert_eq!(expected_cod(&o).value_poisha, 75_000);
}

#[test]
fn position_and_shortfalls() {
    assert_eq!(cod_position_poisha(100_000, 6_000, 90_000), 4_000);
    assert_eq!(outstanding_cod(4_000), 4_000);
    assert_eq!(payable_to_courier(4_000), 0);
    assert_eq!(payable_to_courier(-4_000), 4_000);
    assert_eq!(residual_poisha(100_000, 6_000, 93_999), 1);
    assert_eq!(collection_shortfall(100_000, 95_000), 5_000);
    assert_eq!(remittance_shortfall(95_000, 6_000, 80_000), 9_000);
    assert_eq!((cash_received(-5), cash_disbursed(-5)), (0, 5));
    assert_eq!(residual_severity(5, 10_000), None);
    assert_eq!(residual_severity(6, 10_000), Some(Severity::Yellow));
    assert_eq!(residual_severity(10_001, 10_000), Some(Severity::Red));
    assert_eq!(residual_severity(-10_001, 10_000), Some(Severity::Red));
}

#[test]
fn matcher_precedence_and_account() {
    let mut ix = MatchIndexes::default();
    ix.dispatch_by_consignment.insert(
        "abc".into(),
        DispatchRef {
            id: "d1".into(),
            order_id: Some("o1".into()),
            credential_set_id: Some("cs1".into()),
        },
    );
    ix.order_by_display_id.insert("ord-1".into(), "o2".into());
    let row = MatchIdentifier {
        consignment_id: Some(" ABC ".into()),
        display_id: Some("ORD-1".into()),
        tracking_code: None,
    };
    let m = match_row(&row, &[], &ix);
    assert_eq!(m.method, MatchMethod::ByConsignment);
    assert_eq!(m.credential_set_id.as_deref(), Some("cs1"));
    // descriptor order can put displayId first
    let m = match_row(&row, &[IdentifierField::DisplayId], &ix);
    assert_eq!(m.method, MatchMethod::ByOrderDisplayId);
    let m = match_row(&MatchIdentifier::default(), &[], &ix);
    assert_eq!(m.method, MatchMethod::None);
    assert_eq!(derive_invoice_credential_set_id(&[m]), None);
}

#[test]
fn rules_and_blocking() {
    let ctx = RuleContext {
        row_class: Some("DATA".into()),
        matched: Some(false),
        residual_poisha: Some(20_000),
        arithmetic_delta_poisha: Some(50),
        ..Default::default()
    };
    let f = evaluate_rules(&ctx);
    let ids: Vec<_> = f.iter().map(|x| x.id).collect();
    assert_eq!(
        ids,
        ["NO_MATCH", "ARITHMETIC_MISMATCH_SOFT", "RESIDUAL_LARGE"]
    );
    assert!(is_blocked(&f, &HashSet::new(), false));
    let yellow_only = vec![Finding {
        id: "X",
        severity: Severity::Yellow,
        blocking: false,
    }];
    assert!(is_blocked(&yellow_only, &HashSet::new(), true));
    assert!(!is_blocked(&yellow_only, &HashSet::from(["X"]), true));
    assert!(!is_blocked(&yellow_only, &HashSet::new(), false));
}

#[test]
fn credit_grant_and_apply() {
    // marginal: total 1000, paid 900, new 300 -> excess 200
    assert_eq!(
        marginal_overpay_grant_poisha(100_000, 90_000, 30_000, true),
        20_000
    );
    // already overpaid: only new excess
    assert_eq!(
        marginal_overpay_grant_poisha(100_000, 110_000, 5_000, true),
        5_000
    );
    assert_eq!(marginal_overpay_grant_poisha(100_000, 0, 50_000, false), 0);
    assert_eq!(apply_credit_poisha(5_000, 3_000).unwrap(), 3_000);
    assert!(apply_credit_poisha(0, 3_000).is_err());
    assert_eq!(parse_credit_amount("10.50").unwrap(), 1050);
    assert!(parse_credit_amount("10.505").is_err());
    assert!(parse_credit_amount("-1").is_err());
    assert!(validate_finance_rule("component_sum", "pathao").is_ok());
    assert!(validate_finance_rule("bogus", "pathao").is_err());
    assert!(validate_finance_rule("component_sum", "dhl").is_err());
}
