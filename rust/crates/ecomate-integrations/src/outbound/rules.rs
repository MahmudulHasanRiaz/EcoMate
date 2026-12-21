//! Retry policy: bounded attempts, exponential backoff with cap and
//! jitter, `Retry-After` honored as a floor. Pure and clock-free:
//! callers supply the jitter fraction so tests are deterministic.

use std::time::Duration;

use super::errors::OutboundError;

/// Bounded retry policy for outbound provider calls.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct RetryPolicy {
    /// Total attempts including the first (Node inbox-send: 5).
    pub max_attempts: u32,
    /// First backoff delay (Node inbox-send: 5s).
    pub base_delay: Duration,
    /// Backoff ceiling before jitter.
    pub max_delay: Duration,
}

impl Default for RetryPolicy {
    /// Node inbox-send parity: attempts 5, exponential 5s base.
    fn default() -> Self {
        Self {
            max_attempts: 5,
            base_delay: Duration::from_secs(5),
            max_delay: Duration::from_secs(300),
        }
    }
}

/// What to do after a failed attempt.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RetryDecision {
    /// Wait, then attempt again.
    RetryAfter(Duration),
    /// Budget spent or failure non-retryable: fail clear.
    GiveUp,
}

impl RetryPolicy {
    /// Delay before the next attempt. `attempt` is the 1-based count
    /// of the attempt that just failed; `jitter_fraction` in [0, 1)
    /// scales the delay into [50%, 100%) of the capped exponential
    /// (equal jitter: never a thundering herd, never zero).
    /// A provider `Retry-After` is a floor, never shortened.
    pub fn decide(
        &self,
        attempt: u32,
        error: &OutboundError,
        jitter_fraction: f64,
    ) -> RetryDecision {
        if attempt >= self.max_attempts || !error.is_retryable() {
            return RetryDecision::GiveUp;
        }
        let exponent = attempt.saturating_sub(1).min(16);
        let exponential = self
            .base_delay
            .saturating_mul(1u32 << exponent)
            .min(self.max_delay);
        let fraction = jitter_fraction.clamp(0.0, 0.999_999);
        let jittered = exponential.mul_f64(0.5 + 0.5 * fraction);
        let floor = error
            .retry_after_secs()
            .map(Duration::from_secs)
            .unwrap_or(Duration::ZERO);
        RetryDecision::RetryAfter(jittered.max(floor))
    }
}

/// Classify an HTTP status for retry purposes: 2xx/3xx success is the
/// caller's concern; 429 and 5xx retry, other 4xx never.
pub fn classify_status(status: u16, retry_after_secs: Option<u64>) -> Option<OutboundError> {
    match status {
        200..=399 => None,
        429 | 500..=599 => Some(OutboundError::RetryableStatus {
            status,
            retry_after_secs,
        }),
        _ => Some(OutboundError::NonRetryableStatus { status }),
    }
}

/// Parse a `Retry-After` header value in delta-seconds form.
/// HTTP-date form returns None (callers fall back to backoff).
pub fn parse_retry_after(header: Option<&str>) -> Option<u64> {
    header?.trim().parse::<u64>().ok()
}
