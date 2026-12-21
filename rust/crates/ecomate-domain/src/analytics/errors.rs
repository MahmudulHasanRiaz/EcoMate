//! Typed analytics domain errors (Node messages preserved verbatim).

use thiserror::Error;

/// Analytics range resolution failures. Messages mirror Node
/// `analytics-range.util.ts` throw strings exactly.
#[derive(Debug, Clone, PartialEq, Eq, Error)]
pub enum AnalyticsError {
    /// Custom preset without both dates.
    #[error(
        "custom preset requires both startDate and endDate (YYYY-MM-DD); \
         received startDate={start} endDate={end}"
    )]
    CustomMissingDates {
        /// startDate as received, or `missing`.
        start: String,
        /// endDate as received, or `missing`.
        end: String,
    },
    /// Custom dates that do not resolve to a Dhaka day.
    #[error("unresolvable custom range dates: startDate={start} endDate={end}")]
    CustomUnresolvable {
        /// startDate as received.
        start: String,
        /// endDate as received.
        end: String,
    },
    /// Resolved end precedes start.
    #[error("range end precedes range start: start={start} end={end}")]
    EndBeforeStart {
        /// ISO start instant.
        start: String,
        /// ISO end instant.
        end: String,
    },
}
