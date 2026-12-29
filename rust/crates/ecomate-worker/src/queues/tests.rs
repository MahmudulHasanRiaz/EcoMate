use super::*;
use serde_json::json;
use std::time::Duration;

#[test]
fn registry_matches_node_inventory() {
    assert_eq!(REGISTRY.len(), 22);
    assert_eq!(REGISTRY.iter().filter(|q| q.has_processor).count(), 21);
    assert_eq!(spec("tracking").map(|q| q.concurrency), Some(25));
    assert_eq!(spec("email").map(|q| q.concurrency), Some(20));
    assert_eq!(spec("store-stock-sync").map(|q| q.concurrency), Some(10));
    assert_eq!(
        spec("store-stock-sync").and_then(|q| q.limiter),
        Some(RateLimit {
            max: 30,
            duration_ms: 1000
        })
    );
    // Raised from Node's 1 (global serial provider sends); the
    // per-conversation lock in bodies_inbox is the claim safety.
    assert_eq!(spec("inbox-send").map(|q| q.concurrency), Some(10));
    assert!(!spec("tracking-dlq").is_some_and(|q| q.has_processor));
    assert!(spec("nope").is_none());
    // No duplicate names.
    let mut names: Vec<_> = REGISTRY.iter().map(|q| q.name).collect();
    names.sort_unstable();
    names.dedup();
    assert_eq!(names.len(), 22);
}

#[test]
fn node_default_options() {
    let d = JobOptions::NODE_DEFAULT;
    assert_eq!(d.attempts, 3);
    assert_eq!(d.remove_on_complete, 100);
    assert_eq!(d.remove_on_fail, 1000);
    assert_eq!(d.backoff.delay_for(1), Duration::from_millis(2000));
    assert_eq!(d.backoff.delay_for(2), Duration::from_millis(4000));
    assert_eq!(d.backoff.delay_for(3), Duration::from_millis(8000));
    assert_eq!(JobOptions::RESTORE.attempts, 1);
    assert_eq!(
        JobOptions::LEGACY_MIGRATE.backoff.delay_for(50),
        Duration::from_millis(60_000)
    );
}

#[test]
fn envelope_requires_tenant() {
    assert!(JobEnvelope::parse(&json!({"tenantId":"t1","x":1})).is_ok());
    assert!(matches!(
        JobEnvelope::parse(&json!({"x":1})),
        Err(EnvelopeError::MissingTenant)
    ));
    assert!(matches!(
        JobEnvelope::parse(&json!([1])),
        Err(EnvelopeError::NotObject)
    ));
    // Unknown Node fields survive round-trip.
    let e = JobEnvelope::parse(&json!({"tenantId":"t1","future":true}))
        .unwrap_or_else(|_| panic!("parse"));
    assert_eq!(e.extra.get("future"), Some(&json!(true)));
}

#[test]
fn email_html_fallback_matches_node() {
    let job: EmailJob = serde_json::from_value(json!({
        "tenantId":"t1","to":"a@b.c","context":{"content":"<p>hi</p>"}
    }))
    .unwrap_or_else(|_| panic!("email job"));
    assert_eq!(job.html(), "<p>hi</p>");
}

#[test]
fn leader_lock_ttl_and_decision() {
    assert_eq!(
        LeaderLock::new(Duration::from_secs(1)).ttl(),
        Duration::from_secs(5)
    );
    assert_eq!(
        LeaderLock::new(Duration::from_secs(60)).ttl(),
        Duration::from_secs(60)
    );
    assert_eq!(lock_key("billing"), "ecomate:scheduler-leader:billing");
    assert_eq!(LockDecision::from_acquire(Ok(true)), LockDecision::Run);
    assert_eq!(
        LockDecision::from_acquire(Err(())),
        LockDecision::SkipOnError
    );
}

#[test]
fn drain_policy_bounds_wait() {
    let d = DrainPolicy::default();
    assert!(d.should_wait(3, Duration::from_secs(1)));
    assert!(!d.should_wait(0, Duration::from_secs(1)));
    assert!(!d.should_wait(3, Duration::from_secs(60)));
}
