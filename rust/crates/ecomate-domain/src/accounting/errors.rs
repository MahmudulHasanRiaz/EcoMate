//! Typed accounting/payroll errors; messages mirror Node exactly
//! (main `69d487c` accounting-drizzle.repository / payroll.service).

use thiserror::Error;

/// Domain error; API layer maps to Node HTTP shape (400 unless noted).
#[derive(Debug, Clone, PartialEq, Eq, Error)]
pub enum AccountingError {
    /// Journal with zero lines.
    #[error("Journal entry must have at least one line")]
    EmptyJournal,
    /// A line carrying both sides.
    #[error("Line cannot have both debit and credit")]
    BothSides,
    /// A line carrying neither side.
    #[error("Line must have either debit or credit")]
    NeitherSide,
    /// Double-entry invariant violated (exact Decimal compare).
    #[error("Total debit must equal total credit")]
    Unbalanced,
    /// Posting into a closed period.
    #[error("Cannot post entry to a closed financial period")]
    PeriodClosed,
    /// Entry date outside period bounds.
    #[error("Entry date must be within the financial period")]
    DateOutsidePeriod,
    /// Group (parent) account posted to directly.
    #[error("Account \"{name}\" ({code}) is a group account and cannot be posted to directly")]
    GroupAccount {
        /// Account name.
        name: String,
        /// Account code.
        code: String,
    },
    /// Unknown payslip status target.
    #[error("Invalid transition to \"{0}\"")]
    InvalidTransitionTo(String),
    /// Payslip lifecycle violation (approved is locked).
    #[error("Invalid transition from \"{from}\" to \"{to}\"")]
    InvalidTransition {
        /// Current status.
        from: String,
        /// Requested status.
        to: String,
    },
    /// Payslip period missing/invalid.
    #[error("A payslip period is required")]
    PeriodRequired,
    /// Attendance clock transition violation.
    #[error("{0}")]
    Clock(String),
}
