//! HR pure logic: attendance clock, leave, shifts, expenses.
//! Node: hr-attendance/hr-leave/hr-shifts/hr-self-service/
//! employees/expenses (86 routes with POS lane sibling).

pub mod errors;
pub mod model;
pub mod rules;
#[cfg(test)]
mod tests;

pub use errors::HrError;
pub use model::{ClockAction, ClockState, LeaveBalance, LeaveStatus, Session, ShiftPreset};
pub use rules::{
    clock_transition, day_state, expense_total, late_minutes, leave_available, leave_blocks,
    leave_transition, ranges_overlap, shift_duration_minutes, validate_expense_amount,
    validate_leave_request, validate_rotation, worked_minutes,
};
