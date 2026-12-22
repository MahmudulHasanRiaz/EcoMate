//! Outbound provider calls: retry policy + error classification.
//! Mirrors Node inbox-send discipline (BullMQ attempts 5, exponential
//! backoff 5s base; non-retryable provider failures fail clear
//! immediately instead of burning the retry budget).

mod errors;
pub mod provider;
mod rules;
#[cfg(test)]
mod tests;

pub use errors::OutboundError;
pub use rules::{RetryDecision, RetryPolicy, classify_status, parse_retry_after};
