//! Queue registry, job envelopes, retry/drain policy, scheduler
//! leader lock. PLAN section 8; decision record in
//! `rust/WORKER-QUEUES.md` (BullMQ wire compatibility).

mod envelope;
mod leader;
mod policy;
mod registry;
#[cfg(test)]
#[allow(clippy::panic, clippy::expect_used, clippy::unwrap_used)]
mod tests;

pub use envelope::{
    BackupJob, CourierSettlementImportJob, EmailJob, EnvelopeError, ImportJob, InboxSendJob,
    JobEnvelope, MarketingJob, MediaJob, OrderSmsJob, SecurityEventJob, StockSyncJob,
    TenantBackupJob, TrackingJob,
};
pub use leader::{LeaderLock, LockDecision, lock_key};
pub use policy::{Backoff, DrainPolicy, JobOptions, RetryClass, classify_failure};
pub use registry::{QueueSpec, REGISTRY, RateLimit, spec};
