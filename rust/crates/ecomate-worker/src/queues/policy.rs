//! Retry/backoff/drain policy — Node parity (`queue.module.ts`
//! defaultJobOptions; per-job overrides in `backup.service.ts`).

use std::time::Duration;

/// BullMQ backoff strategy.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Backoff {
    Exponential { delay_ms: u64 },
    Fixed { delay_ms: u64 },
}

impl Backoff {
    /// Delay before retry number `attempt` (1-based: first retry).
    /// BullMQ exponential: `delay * 2^(attempt-1)`.
    pub fn delay_for(&self, attempt: u32) -> Duration {
        match *self {
            Backoff::Fixed { delay_ms } => Duration::from_millis(delay_ms),
            Backoff::Exponential { delay_ms } => {
                let shift = attempt.saturating_sub(1).min(20);
                Duration::from_millis(delay_ms.saturating_mul(1u64 << shift))
            }
        }
    }
}

/// BullMQ job options subset EcoMate uses.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct JobOptions {
    pub attempts: u32,
    pub backoff: Backoff,
    pub remove_on_complete: u32,
    pub remove_on_fail: u32,
}

impl JobOptions {
    /// `queue.module.ts` defaultJobOptions (all queues).
    pub const NODE_DEFAULT: Self = Self {
        attempts: 3,
        backoff: Backoff::Exponential { delay_ms: 2000 },
        remove_on_complete: 100,
        remove_on_fail: 1000,
    };
    /// backup restore: attempts 1 (never auto-retry a restore).
    pub const RESTORE: Self = Self {
        attempts: 1,
        ..Self::NODE_DEFAULT
    };
    /// backup legacy-migrate: attempts 100, fixed 60s.
    pub const LEGACY_MIGRATE: Self = Self {
        attempts: 100,
        backoff: Backoff::Fixed { delay_ms: 60_000 },
        ..Self::NODE_DEFAULT
    };
}

/// Failure class: Node `UnrecoverableError` skips remaining
/// attempts; any other throw retries on the backoff ladder.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RetryClass {
    Retryable,
    Unrecoverable,
}

/// Classify by Node error-name convention: processors throw
/// `UnrecoverableError` with a `snake_case_reason:` prefix
/// (email/inbox/sync processors). Anything else is retryable.
pub fn classify_failure(unrecoverable: bool) -> RetryClass {
    if unrecoverable {
        RetryClass::Unrecoverable
    } else {
        RetryClass::Retryable
    }
}

/// Graceful shutdown: stop claiming, let in-flight jobs finish
/// within the deadline, then release locks (BullMQ stalled check
/// requeues anything still active — jobs are at-least-once).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct DrainPolicy {
    pub deadline: Duration,
}

impl Default for DrainPolicy {
    fn default() -> Self {
        // Must stay below the container stop grace period; long
        // jobs (backup/import) rely on stalled requeue + resume.
        Self {
            deadline: Duration::from_secs(25),
        }
    }
}

impl DrainPolicy {
    /// Whether to keep waiting for `in_flight` jobs after
    /// `elapsed` since shutdown began.
    pub fn should_wait(&self, in_flight: usize, elapsed: Duration) -> bool {
        in_flight > 0 && elapsed < self.deadline
    }
}
