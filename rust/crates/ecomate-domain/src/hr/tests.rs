//! Golden tests: clock machine, leave, shifts, expenses.

#![allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]

use rust_decimal::Decimal;
use std::str::FromStr;

use super::model::*;
use super::rules::*;

fn d(s: &str) -> Decimal {
    Decimal::from_str(s).unwrap()
}

#[test]
fn clock_full_day_and_recheckin() {
    let s = clock_transition(ClockState::NotIn, ClockAction::CheckIn).unwrap();
    assert_eq!(s, ClockState::Working);
    let s = clock_transition(s, ClockAction::BreakStart).unwrap();
    assert_eq!(s, ClockState::OnBreak);
    let s = clock_transition(s, ClockAction::BreakEnd).unwrap();
    let s = clock_transition(s, ClockAction::CheckOut).unwrap();
    assert_eq!(s, ClockState::DayDone);
    // re-check-in same day allowed
    assert_eq!(
        clock_transition(s, ClockAction::CheckIn).unwrap(),
        ClockState::Working
    );
    // checkout while on break allowed
    assert_eq!(
        clock_transition(ClockState::OnBreak, ClockAction::CheckOut).unwrap(),
        ClockState::DayDone
    );
}

#[test]
fn clock_invalid_transitions() {
    assert!(clock_transition(ClockState::NotIn, ClockAction::CheckOut).is_err());
    assert!(clock_transition(ClockState::Working, ClockAction::CheckIn).is_err());
    assert!(clock_transition(ClockState::Working, ClockAction::BreakEnd).is_err());
    assert!(clock_transition(ClockState::DayDone, ClockAction::BreakStart).is_err());
}

#[test]
fn worked_minutes_sessions() {
    let sessions = [
        Session {
            start_min: 540,
            end_min: Some(780),
            break_minutes: 30,
            on_break: false,
        },
        Session {
            start_min: 840,
            end_min: None,
            break_minutes: 0,
            on_break: true,
        },
    ];
    assert_eq!(day_state(&sessions), ClockState::OnBreak);
    assert_eq!(worked_minutes(&sessions, 900), 210 + 60);
    assert_eq!(day_state(&[]), ClockState::NotIn);
    assert_eq!(late_minutes(555, 540, 10), 5);
    assert_eq!(late_minutes(545, 540, 10), 0);
}

#[test]
fn leave_balance_and_validation() {
    let b = LeaveBalance {
        entitled: d("20"),
        used: d("12.5"),
        pending: d("2"),
        carried: d("1.5"),
    };
    assert_eq!(leave_available(&b), d("7"));
    assert!(validate_leave_request(&b, d("7")).is_ok());
    assert!(validate_leave_request(&b, d("7.5")).is_err());
    assert!(validate_leave_request(&b, d("0")).is_err());
}

#[test]
fn leave_overlap_and_transitions() {
    assert!(ranges_overlap(
        "2026-12-20",
        "2026-12-22",
        "2026-12-22",
        "2026-12-25"
    ));
    assert!(!ranges_overlap(
        "2026-12-20",
        "2026-12-21",
        "2026-12-22",
        "2026-12-25"
    ));
    assert!(leave_blocks(LeaveStatus::Pending));
    assert!(!leave_blocks(LeaveStatus::Rejected));
    assert!(leave_transition(LeaveStatus::Pending, LeaveStatus::Approved).is_ok());
    assert!(leave_transition(LeaveStatus::Approved, LeaveStatus::Rejected).is_err());
    assert!(leave_transition(LeaveStatus::Approved, LeaveStatus::Cancelled).is_ok());
}

#[test]
fn shift_duration_overnight_and_rotation() {
    let day = ShiftPreset {
        name: "Day".into(),
        start_min: 540,
        end_min: 1080,
        break_minutes: 60,
    };
    assert_eq!(shift_duration_minutes(&day).unwrap(), 480);
    let night = ShiftPreset {
        name: "Night".into(),
        start_min: 1320,
        end_min: 360,
        break_minutes: 30,
    };
    assert_eq!(shift_duration_minutes(&night).unwrap(), 450);
    let bad = ShiftPreset {
        name: "X".into(),
        start_min: 540,
        end_min: 540,
        break_minutes: 0,
    };
    assert!(shift_duration_minutes(&bad).is_err());
    assert!(
        validate_rotation(
            &[Some(0), Some(0), None, Some(1), Some(1), Some(1), None],
            2
        )
        .is_ok()
    );
    assert!(validate_rotation(&[Some(0); 6], 2).is_err());
    assert!(validate_rotation(&[Some(5), None, None, None, None, None, None], 2).is_err());
}

#[test]
fn expense_exact_poisha() {
    assert_eq!(validate_expense_amount(d("100.005")).unwrap(), d("100.01"));
    assert!(validate_expense_amount(d("0")).is_err());
    assert!(validate_expense_amount(d("-5")).is_err());
    // float would drift; exact sum pinned
    assert_eq!(expense_total(&[d("0.10"), d("0.20")]), d("0.30"));
}
