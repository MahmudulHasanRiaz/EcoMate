//! Marketing domain errors (provisional; pin vs Node at golden).

/// Marketing rule violation.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum MarketingError {
    /// Negative campaign budget.
    NegativeBudget,
}

impl std::fmt::Display for MarketingError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::NegativeBudget => write!(f, "campaign budget cannot be negative"),
        }
    }
}

impl std::error::Error for MarketingError {}
