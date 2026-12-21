//! Scheduler leader lock for the 44 `setInterval` sites
//! (inventory/schedulers.csv; zero @Cron). Today schedulers run
//! on tenant-api/saas-api processes gated by
//! `schedulersEnabled()` (WORKER_MODE), so multi-replica safety
//! is per-site unverified. Rust design: every interval site
//! becomes a named scheduler that must hold a Redis leader lock
//! before each tick; only the holder runs the tick.
//!
//! Lock protocol (single Redis, no Redlock quorum — same trust
//! domain as BullMQ): `SET key token NX PX ttl`, renew with a
//! compare-and-expire Lua script, release with compare-and-del.
//! Token is a per-process UUID; TTL = 2x tick interval capped
//! at 60s so a dead leader frees the schedule within one tick.

use std::time::Duration;

/// Redis key for a scheduler's leader lock.
pub fn lock_key(scheduler: &str) -> String {
    format!("ecomate:scheduler-leader:{scheduler}")
}

/// Leader-lock parameters for one interval site.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct LeaderLock {
    pub tick: Duration,
}

impl LeaderLock {
    pub fn new(tick: Duration) -> Self {
        Self { tick }
    }

    /// Lock TTL: 2 ticks, clamped to [5s, 60s].
    pub fn ttl(&self) -> Duration {
        (self.tick * 2).clamp(Duration::from_secs(5), Duration::from_secs(60))
    }

    /// Renew when remaining TTL drops below one tick.
    pub fn should_renew(&self, remaining: Duration) -> bool {
        remaining < self.tick
    }
}

/// Outcome of an acquire attempt.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum LockDecision {
    /// We hold the lock; run the tick.
    Run,
    /// Another replica holds it; skip this tick silently.
    Skip,
    /// Redis error: fail closed (skip) — a doubled billing/
    /// purge tick is worse than a missed one; next tick retries.
    SkipOnError,
}

impl LockDecision {
    pub fn from_acquire(acquired: Result<bool, ()>) -> Self {
        match acquired {
            Ok(true) => LockDecision::Run,
            Ok(false) => LockDecision::Skip,
            Err(()) => LockDecision::SkipOnError,
        }
    }
}
