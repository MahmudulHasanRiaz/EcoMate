//! Outbound call errors, split by retryability at the type level.

/// Why an outbound provider call failed.
#[derive(Debug, thiserror::Error)]
pub enum OutboundError {
    /// Transport failure (connect/timeout/body): retryable.
    #[error("provider transport error: {0}")]
    Transport(#[from] reqwest::Error),
    /// Provider answered with a retryable status (429 / 5xx).
    #[error("provider retryable status {status}")]
    RetryableStatus {
        /// HTTP status code.
        status: u16,
        /// `Retry-After` seconds when the provider sent one.
        retry_after_secs: Option<u64>,
    },
    /// Provider answered with a non-retryable status (other 4xx):
    /// retrying the same payload can never succeed.
    #[error("provider non-retryable status {status}")]
    NonRetryableStatus {
        /// HTTP status code.
        status: u16,
    },
}

impl OutboundError {
    /// Whether another attempt may succeed.
    pub fn is_retryable(&self) -> bool {
        match self {
            Self::Transport(error) => error.is_timeout() || error.is_connect() || error.is_body(),
            Self::RetryableStatus { .. } => true,
            Self::NonRetryableStatus { .. } => false,
        }
    }

    /// Provider-supplied `Retry-After`, when present.
    pub fn retry_after_secs(&self) -> Option<u64> {
        match self {
            Self::RetryableStatus {
                retry_after_secs, ..
            } => *retry_after_secs,
            _ => None,
        }
    }
}
