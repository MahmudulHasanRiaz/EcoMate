//! Golden tests: POS totals, exact payments, session close.

#![allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]

use rust_decimal::Decimal;
use std::str::FromStr;

use super::model::*;
use super::rules::*;

fn d(s: &str) -> Decimal {
    Decimal::from_str(s).unwrap()
}

fn line(price: &str, qty: i64, discount: &str) -> SaleLine {
    SaleLine {
        item_id: "p1".into(),
        unit_price: d(price),
        quantity: qty,
        discount: d(discount),
    }
}

#[test]
fn sale_totals_exact_poisha() {
    // 4.27 x1 with 50% handled as discount leg 2.14 (HALF_UP)
    let t = sale_totals(&[line("4.27", 1, "2.14"), line("10.10", 3, "0")], d("0.20")).unwrap();
    assert_eq!(t.subtotal, d("34.57"));
    assert_eq!(t.discount_total, d("2.34"));
    assert_eq!(t.total, d("32.23"));
}

#[test]
fn sale_discount_floor_and_validation() {
    let t = sale_totals(&[line("10", 1, "0")], d("15")).unwrap();
    assert_eq!(t.total, Decimal::ZERO);
    assert_eq!(t.discount_total, d("10"));
    assert!(sale_totals(&[], d("0")).is_err());
    assert!(sale_totals(&[line("10", 0, "0")], d("0")).is_err());
    assert!(sale_totals(&[line("10", 1, "11")], d("0")).is_err());
}

#[test]
fn payments_must_sum_exactly() {
    let total = d("32.23");
    let ok = vec![
        PosPayment {
            method: "CASH".into(),
            amount: d("20"),
        },
        PosPayment {
            method: "CARD".into(),
            amount: d("12.23"),
        },
    ];
    assert!(validate_payments_exact(&ok, total).is_ok());
    let short = vec![PosPayment {
        method: "CASH".into(),
        amount: d("32.22"),
    }];
    assert!(validate_payments_exact(&short, total).is_err());
    // empty = implicit CASH full total
    let implicit = validate_payments_exact(&[], total).unwrap();
    assert_eq!(implicit[0].method, "CASH");
    assert_eq!(implicit[0].amount, total);
    assert_eq!(change_due(d("50"), total), d("17.77"));
}

#[test]
fn session_close_variance() {
    assert_eq!(
        close_session(SessionState::Open, d("500"), d("1250.30"), d("1750.30")).unwrap(),
        Decimal::ZERO
    );
    assert_eq!(
        close_session(SessionState::Open, d("500"), d("1250.30"), d("1740")).unwrap(),
        d("-10.30")
    );
    assert!(close_session(SessionState::Closed, d("0"), d("0"), d("0")).is_err());
}

#[test]
fn stock_validation() {
    assert!(validate_stock(&[("p1".into(), 2, 5)]).is_ok());
    assert!(validate_stock(&[("p1".into(), 6, 5)]).is_err());
}
