//! HR rules: clock state machine, worked minutes, leave
//! balance/overlap, shift duration + rotation, expense totals.
//! Node evidence: hr-attendance.service state machine
//! (checkIn/breakStart/breakEnd/checkOut, FOR UPDATE day lock,
//! exactly-once), hr-leave overlap gate (pending/approved),
//! expenses summary. Money exact Decimal, HALF_UP once.

use rust_decimal::{Decimal, RoundingStrategy};

use super::errors::HrError;
use super::model::{ClockAction, ClockState, LeaveBalance, LeaveStatus, Session, ShiftPreset};

/// Clock transition. Re-check-in after day-done starts a new
/// session same day (Node allows; header widget shows working).
pub fn clock_transition(state: ClockState, action: ClockAction) -> Result<ClockState, HrError> {
    use ClockAction::*;
    use ClockState::*;
    match (state, action) {
        (NotIn, CheckIn) | (DayDone, CheckIn) => Ok(Working),
        (Working, BreakStart) => Ok(OnBreak),
        (OnBreak, BreakEnd) => Ok(Working),
        (Working, CheckOut) | (OnBreak, CheckOut) => Ok(DayDone),
        _ => Err(HrError::Clock {
            state: state.name(),
            action: action.name(),
        }),
    }
}

/// Derive day state from sessions (last session wins).
pub fn day_state(sessions: &[Session]) -> ClockState {
    match sessions.last() {
        None => ClockState::NotIn,
        Some(s) if s.end_min.is_some() => ClockState::DayDone,
        Some(s) if s.on_break => ClockState::OnBreak,
        Some(_) => ClockState::Working,
    }
}

/// Worked minutes across sessions: sum(end-start-break),
/// open session measured to `now_min`; floored at zero each.
pub fn worked_minutes(sessions: &[Session], now_min: i64) -> i64 {
    sessions
        .iter()
        .map(|s| (s.end_min.unwrap_or(now_min) - s.start_min - s.break_minutes).max(0))
        .sum()
}

/// Late minutes vs shift start (0 if early/on time).
pub fn late_minutes(check_in_min: i64, shift_start_min: i64, grace_min: i64) -> i64 {
    (check_in_min - shift_start_min - grace_min).max(0)
}

/// Available leave = entitled + carried - used - pending.
pub fn leave_available(b: &LeaveBalance) -> Decimal {
    b.entitled + b.carried - b.used - b.pending
}

/// Validate a new leave request: positive days, within
/// available balance (pending reserves, Node overlap gate
/// counts pending+approved).
pub fn validate_leave_request(b: &LeaveBalance, days: Decimal) -> Result<(), HrError> {
    if days <= Decimal::ZERO {
        return Err(HrError::Leave("Leave days must be positive".into()));
    }
    let available = leave_available(b);
    if days > available {
        return Err(HrError::InsufficientLeave {
            requested: days.normalize().to_string(),
            available: available.normalize().to_string(),
        });
    }
    Ok(())
}

/// Inclusive date-range overlap (ISO dates compare lexically).
pub fn ranges_overlap(a_start: &str, a_end: &str, b_start: &str, b_end: &str) -> bool {
    a_start <= b_end && b_start <= a_end
}

/// Only pending/approved block a new request (Node gate).
pub fn leave_blocks(status: LeaveStatus) -> bool {
    matches!(status, LeaveStatus::Pending | LeaveStatus::Approved)
}

/// Leave decision transition: pending -> approved/rejected/
/// cancelled; approved -> cancelled only.
pub fn leave_transition(from: LeaveStatus, to: LeaveStatus) -> Result<LeaveStatus, HrError> {
    use LeaveStatus::*;
    match (from, to) {
        (Pending, Approved)
        | (Pending, Rejected)
        | (Pending, Cancelled)
        | (Approved, Cancelled) => Ok(to),
        _ => Err(HrError::Leave(format!(
            "Cannot move leave request from {from:?} to {to:?}"
        ))),
    }
}

/// Shift duration minutes; end<=start = overnight (+1440).
/// Break deducted, floored at zero. Equal start/end rejected
/// as ambiguous (0h vs 24h) unless break makes it explicit —
/// Node presets always carry distinct times.
pub fn shift_duration_minutes(p: &ShiftPreset) -> Result<i64, HrError> {
    if !(0..1440).contains(&p.start_min) || !(0..1440).contains(&p.end_min) {
        return Err(HrError::Shift("Shift times must be within a day".into()));
    }
    if p.start_min == p.end_min {
        return Err(HrError::Shift("Shift start and end cannot be equal".into()));
    }
    let span = if p.end_min > p.start_min {
        p.end_min - p.start_min
    } else {
        p.end_min + 1440 - p.start_min
    };
    Ok((span - p.break_minutes).max(0))
}

/// Rotation roster: preset index per weekday (Mon=0..Sun=6),
/// `None` = weekly off. Validates length exactly 7.
pub fn validate_rotation(roster: &[Option<usize>], preset_count: usize) -> Result<(), HrError> {
    if roster.len() != 7 {
        return Err(HrError::Shift(
            "Rotation must cover exactly 7 weekdays".into(),
        ));
    }
    if roster.iter().flatten().any(|&i| i >= preset_count) {
        return Err(HrError::Shift(
            "Rotation references unknown shift preset".into(),
        ));
    }
    Ok(())
}

/// Expense amount validation + HALF_UP 2dp once (exact poisha).
pub fn validate_expense_amount(amount: Decimal) -> Result<Decimal, HrError> {
    if amount <= Decimal::ZERO {
        return Err(HrError::Expense("Expense amount must be positive".into()));
    }
    Ok(amount.round_dp_with_strategy(2, RoundingStrategy::MidpointAwayFromZero))
}

/// Expense summary total: exact sum of rounded legs.
pub fn expense_total(amounts: &[Decimal]) -> Decimal {
    amounts
        .iter()
        .map(|a| a.round_dp_with_strategy(2, RoundingStrategy::MidpointAwayFromZero))
        .sum()
}
