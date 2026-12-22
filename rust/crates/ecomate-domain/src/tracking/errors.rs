//! Tracking domain errors (provisional messages; pin vs Node at
//! golden pass).

/// Tracking rule violation.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum TrackingError {
    /// Consignment id missing/blank.
    MissingConsignment,
}

impl std::fmt::Display for TrackingError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::MissingConsignment => write!(f, "consignment id is required"),
        }
    }
}

impl std::error::Error for TrackingError {}
