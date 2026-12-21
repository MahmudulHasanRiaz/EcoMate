//! HR types: clock day state, leave, shifts, expenses.

use rust_decimal::Decimal;
use serde::{Deserialize, Serialize};

/// Attendance day state; mirrors admin header widget semantics
/// (Boss 2026-12-21): not-in neutral, working green+pulse,
/// break amber+pulse, day-done soft red still.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum ClockState {
    /// No session today yet.
    NotIn,
    /// Checked in, not on break.
    Working,
    /// Checked in, on break.
    OnBreak,
    /// Checked out; day complete (re-check-in allowed).
    DayDone,
}

impl ClockState {
    /// Stable wire name.
    pub fn name(self) -> &'static str {
        match self {
            Self::NotIn => "not-in",
            Self::Working => "working",
            Self::OnBreak => "break",
            Self::DayDone => "day-done",
        }
    }
}

/// Clock action from attendance endpoints.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ClockAction {
    /// POST check-in.
    CheckIn,
    /// POST break/start.
    BreakStart,
    /// POST break/end.
    BreakEnd,
    /// POST check-out.
    CheckOut,
}

impl ClockAction {
    /// Stable wire name.
    pub fn name(self) -> &'static str {
        match self {
            Self::CheckIn => "check-in",
            Self::BreakStart => "break-start",
            Self::BreakEnd => "break-end",
            Self::CheckOut => "check-out",
        }
    }
}

/// One attendance session within a day (minutes since midnight,
/// Asia/Dhaka local; `None` end = still open).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Session {
    /// Check-in minute.
    pub start_min: i64,
    /// Check-out minute, if closed.
    pub end_min: Option<i64>,
    /// Total break minutes inside the session.
    pub break_minutes: i64,
    /// Currently on break.
    pub on_break: bool,
}

/// Leave balance for one leave type / year. Days are exact
/// decimals (half days = 0.5); never float.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LeaveBalance {
    /// Annual entitlement days.
    pub entitled: Decimal,
    /// Approved + taken days.
    pub used: Decimal,
    /// Pending request days (reserved, not yet used).
    pub pending: Decimal,
    /// Carried-over days from previous year.
    pub carried: Decimal,
}

/// Leave request lifecycle (Node hr-leave statuses).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum LeaveStatus {
    /// Awaiting decision; counts against pending.
    Pending,
    /// Approved; counts against used.
    Approved,
    /// Rejected; counts nowhere.
    Rejected,
    /// Cancelled by employee/admin; counts nowhere.
    Cancelled,
}

/// Shift preset: local start/end minutes; end <= start means
/// overnight (crosses midnight).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ShiftPreset {
    /// Preset name.
    pub name: String,
    /// Start minute since midnight (0..1440).
    pub start_min: i64,
    /// End minute since midnight (0..1440).
    pub end_min: i64,
    /// Unpaid break minutes deducted from duration.
    pub break_minutes: i64,
}

/// Weekday for rotation rosters (Mon=0 .. Sun=6).
pub type Weekday = u8;
