//! Outbound provider calls: retry policy + error classification.
//! Mirrors Node inbox-send discipline (BullMQ attempts 5, exponential
//! backoff 5s base; non-retryable provider failures fail clear
//! immediately instead of burning the retry budget).

pub mod courier_booking;
mod errors;
pub mod marketing;
pub mod marketing_sync;
pub mod provider;
mod rules;
pub mod store;
pub mod store_custom;
pub mod store_write;
#[cfg(test)]
mod tests;

pub use errors::OutboundError;
pub use rules::{RetryDecision, RetryPolicy, classify_status, parse_retry_after};
