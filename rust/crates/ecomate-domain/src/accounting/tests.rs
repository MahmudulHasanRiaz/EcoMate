//! Golden tests: journal balance invariant, reports, payroll
//! lifecycle, attendance clock. Expected values hand-computed
//! from Node rules (main `69d487c`), money exact.

#![allow(clippy::panic, clippy::expect_used, clippy::unwrap_used)]

use rust_decimal::Decimal;
use std::str::FromStr;

use super::errors::AccountingError;
use super::model::*;
use super::rules::*;

fn d(s: &str) -> Decimal {
    Decimal::from_str(s).unwrap()
}
fn line(acct: &str, debit: &str, credit: &str) -> JournalLine {
    JournalLine {
        account_id: acct.into(),
        debit: d(debit),
        credit: d(credit),
        description: None,
    }
}

#[test]
fn balanced_journal_posts_exact() {
    let j =
        validate_journal(&[line("cash", "1000.00", "0"), line("sales", "0", "1000.00")]).unwrap();
    assert_eq!(j.total_debit, d("1000.00"));
    assert_eq!(j.total_debit, j.total_credit);
}

#[test]
fn multi_leg_balance_and_half_up_rounding_once() {
    // 33.335 rounds HALF_UP to 33.34 per leg before summing.
    let j = validate_journal(&[
        line("a", "33.335", "0"),
        line("b", "33.335", "0"),
        line("c", "0", "66.68"),
    ])
    .unwrap();
    assert_eq!(j.total_debit, d("66.68"));
}

#[test]
fn unbalanced_rejected_exact_message() {
    let e = validate_journal(&[line("a", "100", "0"), line("b", "0", "99.99")]).unwrap_err();
    assert_eq!(e, AccountingError::Unbalanced);
    assert_eq!(e.to_string(), "Total debit must equal total credit");
}

#[test]
fn empty_both_neither_precedence() {
    assert_eq!(
        validate_journal(&[]).unwrap_err(),
        AccountingError::EmptyJournal
    );
    assert_eq!(
        validate_journal(&[line("a", "1", "1")]).unwrap_err(),
        AccountingError::BothSides
    );
    assert_eq!(
        validate_journal(&[line("a", "0", "0")]).unwrap_err(),
        AccountingError::NeitherSide
    );
}

#[test]
fn poisha_exact_no_float_residue() {
    // 0.10 + 0.20 == 0.30 exactly (f64 would diverge).
    let j = validate_journal(&[
        line("a", "0.10", "0"),
        line("b", "0.20", "0"),
        line("c", "0", "0.30"),
    ])
    .unwrap();
    assert_eq!(j.total_credit, d("0.30"));
}

#[test]
fn period_gates() {
    assert_eq!(
        check_period_open(true).unwrap_err(),
        AccountingError::PeriodClosed
    );
    assert!(check_period_open(false).is_ok());
    assert!(check_entry_date((2026, 12, 1), (2026, 12, 1), (2026, 12, 31)).is_ok());
    assert_eq!(
        check_entry_date((2027, 1, 1), (2026, 12, 1), (2026, 12, 31)).unwrap_err(),
        AccountingError::DateOutsidePeriod
    );
    assert!(matches!(
        check_postable(true, "Assets", "1000"),
        Err(AccountingError::GroupAccount { .. })
    ));
}

#[test]
fn reports_totals() {
    let rows = vec![
        ReportRow {
            account_type: AccountType::Asset,
            total_debit: d("5000"),
            total_credit: d("1000"),
        },
        ReportRow {
            account_type: AccountType::Liability,
            total_debit: d("0"),
            total_credit: d("2000"),
        },
        ReportRow {
            account_type: AccountType::Equity,
            total_debit: d("0"),
            total_credit: d("2000"),
        },
        ReportRow {
            account_type: AccountType::Income,
            total_debit: d("0"),
            total_credit: d("3000"),
        },
        ReportRow {
            account_type: AccountType::Expense,
            total_debit: d("1200"),
            total_credit: d("0"),
        },
    ];
    assert_eq!(trial_balance_totals(&rows), (d("6200"), d("8000")));
    assert_eq!(
        profit_and_loss_totals(&rows),
        (d("3000"), d("1200"), d("1800"))
    );
    assert_eq!(
        balance_sheet_totals(&rows),
        (d("4000"), d("2000"), d("2000"))
    );
}

#[test]
fn payslip_lifecycle_approved_locked() {
    assert_eq!(
        payslip_transition(PayslipStatus::Draft, "reviewed").unwrap(),
        PayslipStatus::Reviewed
    );
    assert_eq!(
        payslip_transition(PayslipStatus::Reviewed, "approved").unwrap(),
        PayslipStatus::Approved
    );
    // draft -> approved skips review: invalid
    assert!(matches!(
        payslip_transition(PayslipStatus::Draft, "approved"),
        Err(AccountingError::InvalidTransition { .. })
    ));
    // approved locked: no cancel
    assert_eq!(
        payslip_transition(PayslipStatus::Approved, "cancelled")
            .unwrap_err()
            .to_string(),
        "Invalid transition from \"approved\" to \"cancelled\""
    );
    assert_eq!(
        payslip_transition(PayslipStatus::Draft, "paid")
            .unwrap_err()
            .to_string(),
        "Invalid transition to \"paid\""
    );
}

#[test]
fn salary_expense_excludes_commission() {
    let items = vec![
        PayslipItem {
            kind: "earnings".into(),
            label: "Basic".into(),
            amount: d("30000"),
        },
        PayslipItem {
            kind: "earnings".into(),
            label: "Commission".into(),
            amount: d("5000.555"),
        },
    ];
    // 35000.56 - 5000.555 = 30000.005 -> HALF_UP 30000.01
    assert_eq!(salary_expense_amount(d("35000.56"), &items), d("30000.01"));
    assert_eq!(period_key(2026, 12), "2026-12");
    assert_eq!(outstanding(d("10000"), d("3333.33")), d("6666.67"));
}

#[test]
fn attendance_clock_machine() {
    use ClockAction::*;
    use ClockState::*;
    let s = clock_transition(NotIn, ClockIn).unwrap();
    let s = clock_transition(s, BreakStart).unwrap();
    assert_eq!(s, OnBreak);
    let s = clock_transition(s, BreakEnd).unwrap();
    assert_eq!(clock_transition(s, ClockOut).unwrap(), DayDone);
    assert!(clock_transition(NotIn, ClockOut).is_err());
    assert!(clock_transition(Working, ClockIn).is_err());
    assert_eq!(worked_minutes(540, 1080, 60), 480);
    assert_eq!(worked_minutes(1080, 540, 0), 0);
}

#[test]
fn pagination_clamp() {
    assert_eq!(clamp_pagination(None, None, 10), (1, 10));
    assert_eq!(clamp_pagination(Some(0), Some(500), 20), (1, 100));
}
