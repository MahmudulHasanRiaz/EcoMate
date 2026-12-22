//! Returns domain errors (provisional messages; pin vs Node at
//! golden pass).

/// Refund rule violation.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ReturnsError {
    /// Requested refund <= 0.
    NonPositive,
    /// Requested refund above the refundable ceiling.
    ExceedsRefundable,
}

impl std::fmt::Display for ReturnsError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::NonPositive => write!(f, "refund amount must be positive"),
            Self::ExceedsRefundable => write!(f, "refund exceeds refundable amount"),
        }
    }
}

impl std::error::Error for ReturnsError {}
