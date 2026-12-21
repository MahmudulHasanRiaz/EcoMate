//! Retry policy tests: Node inbox-send parity (5 attempts, 5s
//! exponential base), Retry-After floor, non-retryable fail-clear.

#![allow(clippy::panic, clippy::expect_used, clippy::unwrap_used)]

use std::time::Duration;

use super::errors::OutboundError;
use super::rules::{RetryDecision, RetryPolicy, classify_status, parse_retry_after};

#[test]
fn backoff_schedule_and_budget() {
    let policy = RetryPolicy::default();
    let error = OutboundError::RetryableStatus {
        status: 503,
        retry_after_secs: None,
    };
    // Jitter fraction 1.0-ish -> full exponential: 5, 10, 20, 40s.
    for (attempt, secs) in [(1, 5), (2, 10), (3, 20), (4, 40)] {
        match policy.decide(attempt, &error, 0.999_999) {
            RetryDecision::RetryAfter(delay) => {
                assert!(delay <= Duration::from_secs(secs), "{delay:?}");
                assert!(delay > Duration::from_secs(secs) / 2, "{delay:?}");
            }
            RetryDecision::GiveUp => panic!("attempt {attempt} must retry"),
        }
    }
    // Fifth failure spends the budget.
    assert_eq!(policy.decide(5, &error, 0.5), RetryDecision::GiveUp);
    // Zero jitter still waits half the exponential, never zero.
    assert_eq!(
        policy.decide(1, &error, 0.0),
        RetryDecision::RetryAfter(Duration::from_millis(2500))
    );
}

#[test]
fn retry_after_is_a_floor() {
    let policy = RetryPolicy::default();
    let error = OutboundError::RetryableStatus {
        status: 429,
        retry_after_secs: Some(120),
    };
    assert_eq!(
        policy.decide(1, &error, 0.0),
        RetryDecision::RetryAfter(Duration::from_secs(120))
    );
    assert_eq!(parse_retry_after(Some(" 30 ")), Some(30));
    assert_eq!(
        parse_retry_after(Some("Wed, 21 Oct 2015 07:28:00 GMT")),
        None
    );
    assert_eq!(parse_retry_after(None), None);
}

#[test]
fn status_classification() {
    assert!(classify_status(200, None).is_none());
    assert!(classify_status(302, None).is_none());
    let policy = RetryPolicy::default();
    let bad_request = classify_status(400, None).unwrap();
    assert!(!bad_request.is_retryable());
    assert_eq!(policy.decide(1, &bad_request, 0.5), RetryDecision::GiveUp);
    assert!(classify_status(429, None).unwrap().is_retryable());
    assert!(classify_status(500, None).unwrap().is_retryable());
    assert!(!classify_status(404, None).unwrap().is_retryable());
}
