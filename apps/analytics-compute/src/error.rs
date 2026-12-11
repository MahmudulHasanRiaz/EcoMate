//! Errors for the pure compute core.
//!
//! The TS code throws `Error` in a few pure functions (unknown order status,
//! inverted marketing period, invalid DOI inputs). Rust returns these as
//! `Err` instead; the NestJS adapter converts them back into thrown errors
//! so service behaviour is unchanged.

use std::fmt;

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ComputeError {
    /// `isFinalStatus` / `recognitionGroup` / `isRevenueRecognised` on a
    /// status string that is not one of the 16 known `ORDER_STATUSES`.
    /// TS: `throw new Error(\`Unknown order status: ${status}\`)`.
    UnknownStatus(String),
    /// `marketingPeriodCost` with `periodEnd < periodStart`.
    /// TS: `throw new Error('marketing period end precedes period start: …')`.
    InvalidMarketingRange { start: String, end: String },
    /// `computeDOI` / `classifyMovement` with a negative or otherwise
    /// invalid numeric input. TS: `throw new Error('computeDOI: … must be
    /// a finite non-negative number …')`.
    InvalidDoiInput { field: &'static str, value: String },
    /// JSON boundary failure (malformed input JSON / unserializable
    /// output). No TS equivalent — the TS code never crosses a JSON
    /// boundary for compute; the adapter surfaces this as a thrown error.
    InvalidInput(String),
}

impl fmt::Display for ComputeError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            ComputeError::UnknownStatus(s) => write!(f, "Unknown order status: {s}"),
            ComputeError::InvalidMarketingRange { start, end } => write!(
                f,
                "marketing period end precedes period start: periodStart={start} periodEnd={end}"
            ),
            ComputeError::InvalidDoiInput { field, value } => write!(
                f,
                "computeDOI: {field} must be a finite non-negative number (received {value})"
            ),
            ComputeError::InvalidInput(msg) => write!(f, "invalid input: {msg}"),
        }
    }
}

impl std::error::Error for ComputeError {}
