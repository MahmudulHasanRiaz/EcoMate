//! Typed HR errors; messages mirror Node hr-* services where known.

use thiserror::Error;

/// HR domain error.
#[derive(Debug, Error, PartialEq, Eq)]
pub enum HrError {
    /// Invalid clock transition for the current day state.
    #[error("Invalid clock action {action} from state {state}")]
    Clock {
        /// Current state name.
        state: &'static str,
        /// Attempted action name.
        action: &'static str,
    },
    /// Leave request exceeds available balance.
    #[error("Insufficient leave balance: requested {requested} day(s), available {available}")]
    InsufficientLeave {
        /// Requested days (half-day units / 2 rendered by caller).
        requested: String,
        /// Available days.
        available: String,
    },
    /// Leave date range invalid or overlapping.
    #[error("{0}")]
    Leave(String),
    /// Shift definition invalid.
    #[error("{0}")]
    Shift(String),
    /// Expense validation failed.
    #[error("{0}")]
    Expense(String),
}
