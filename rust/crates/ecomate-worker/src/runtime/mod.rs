//! Worker runtime: BullMQ consumption over the vendored
//! bullmq-official client (BULLMQ-SPIKE.md GO verdict, deliberate
//! vendoring decision wave 4). Claims ONLY queues with a wired
//! processor seam; per-queue concurrency/limiter from the
//! registry; graceful drain = stop claiming, wait in-flight up
//! to DrainPolicy (25s), stalled requeue covers the rest.

mod bodies_common;
mod bodies_inbox;
mod bodies_marketing;
mod bodies_media;
mod bodies_settlement;
mod bodies_simple;
mod bodies_store_adapter;
mod bodies_tracking;
mod order_sms_body;
mod processors;
mod processors_more;
mod processors_store;
mod scheduler;
mod store_sync_engine;
#[cfg(test)]
#[allow(clippy::panic, clippy::expect_used, clippy::unwrap_used)]
mod tests;

pub use bodies_common::TenantSweep;
pub use bodies_inbox::DbInboxSender;
pub use bodies_marketing::{AppCipherAdapter, DbMarketingSyncer, MarketingState};
pub use bodies_media::DbMediaProcessor;
pub use bodies_settlement::DbSettlementImporter;
pub use bodies_simple::{
    DbBackup, DbSecurityAggregate, DbSecurityEvents, DbStorageGauge, DbTenantBackup,
};
pub use bodies_store_adapter::IntegrationsStoreProvider;
pub use bodies_tracking::DbTrackingDispatcher;
pub use order_sms_body::{
    CircuitAcquire, RelayDecision, SMS_OUTBOX_MAX_AGE_MS, SMS_OUTBOX_MAX_TRANSIENT_ATTEMPTS,
    SmsCircuit, relay_decision, relay_reference, sms_wake_jitter_ms,
};
pub use processors::{
    BoxFuture, EmailSender, JobContext, ProcessError, Processors, StockSyncer, TrackingDispatchJob,
    TrackingDispatcher, ok_value,
};
pub use processors_more::{
    BackupAction, BackupRunner, CourierSettlementImporter, InboxSender, MarketingSyncer,
    MediaProcessor, OrderSmsSender, SecurityAggregator, SecurityEventRecorder, StorageGauge,
    TenantBackupRunner,
};
pub use processors_store::{STORE_QUEUES, StoreSyncJob, StoreSyncer, flag_enabled};
pub use scheduler::{
    IntervalScheduler, LeaderClient, RepeatableSpec, SchedulerRuntime, node_repeatables,
    register_repeatables,
};
pub use store_sync_engine::{EnqueueFn, PushOutcome, StoreCipher, StoreProvider, StoreSyncEngine};

use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};

use bullmq::Worker;
use bullmq::options::{RateLimiterOptions, RedisConnectionOptions, WorkerOptions};

use crate::queues::{DrainPolicy, spec};

/// Redis URL from the Node env contract (same as ecomate-cache):
/// REDIS_URL, else REDIS_HOST/PORT/PASSWORD.
pub fn redis_url_from_env() -> String {
    if let Ok(url) = std::env::var("REDIS_URL")
        && !url.is_empty()
    {
        return url;
    }
    let host = std::env::var("REDIS_HOST").unwrap_or_else(|_| "127.0.0.1".into());
    let port = std::env::var("REDIS_PORT").unwrap_or_else(|_| "6379".into());
    match std::env::var("REDIS_PASSWORD") {
        Ok(p) if !p.is_empty() => format!("redis://:{}@{}:{}", percent_encode(&p), host, port),
        _ => format!("redis://{host}:{port}"),
    }
}

fn percent_encode(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    for b in s.bytes() {
        match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => {
                out.push(b as char)
            }
            _ => out.push_str(&format!("%{b:02X}")),
        }
    }
    out
}

/// Live runtime handle. `consuming` is true only while at least
/// one BullMQ worker is actually running.
pub struct WorkerRuntime {
    workers: Vec<Worker>,
    consuming: Arc<AtomicBool>,
    claimed: Vec<&'static str>,
}

impl WorkerRuntime {
    /// Start consuming every claimed queue. Fails if Redis is
    /// unreachable or no processor seam is wired (never pretend).
    pub async fn start(redis_url: &str, processors: Processors) -> Result<Self, String> {
        let claimed = processors.claimed_queues();
        if claimed.is_empty() {
            return Err("no processor seams wired; refusing to claim queues".into());
        }
        let processors = Arc::new(processors);
        let mut workers = Vec::new();
        for queue in &claimed {
            let spec = spec(queue).ok_or_else(|| format!("unknown queue {queue}"))?;
            let opts = WorkerOptions {
                connection: RedisConnectionOptions {
                    url: redis_url.to_string(),
                    ..Default::default()
                },
                concurrency: spec.concurrency as usize,
                limiter: spec.limiter.map(|l| RateLimiterOptions {
                    max: l.max as u64,
                    duration: l.duration_ms,
                }),
                ..Default::default()
            };
            let processors = Arc::clone(&processors);
            let queue_name = *queue;
            let worker = Worker::with_options(
                queue,
                move |job: bullmq::Job, _token| {
                    let processors = Arc::clone(&processors);
                    Box::pin(async move {
                        let id = job.id().to_string();
                        let ctx = JobContext {
                            id: id.clone(),
                            name: job.name().to_string(),
                            attempts_made: job.attempts_made(),
                            max_attempts: job.opts().attempts.unwrap_or(1),
                        };
                        let data = job.data().clone();
                        tracing::debug!(
                            queue = queue_name,
                            job_id = %id,
                            attempts_made = job.attempts_made(),
                            "processing job"
                        );
                        processors
                            .process(queue_name, &ctx, &data)
                            .await
                            .map_err(ProcessError::into_bullmq)
                    })
                },
                opts,
            )
            .await
            .map_err(|e| format!("worker start failed for {queue}: {e}"))?;
            tracing::info!(queue, concurrency = spec.concurrency, "consuming queue");
            workers.push(worker);
        }
        Ok(Self {
            workers,
            consuming: Arc::new(AtomicBool::new(true)),
            claimed,
        })
    }

    pub fn consuming(&self) -> bool {
        self.consuming.load(Ordering::SeqCst) && self.workers.iter().all(|w| w.is_running())
    }

    pub fn claimed_queues(&self) -> &[&'static str] {
        &self.claimed
    }

    /// Graceful drain: close each worker with the drain deadline
    /// as its wait budget (BullMQ close waits for active jobs).
    pub async fn shutdown(self, drain: DrainPolicy) {
        self.consuming.store(false, Ordering::SeqCst);
        let budget_ms = drain.deadline.as_millis() as u64;
        for worker in &self.workers {
            if let Err(e) = worker.close(budget_ms).await {
                tracing::warn!(error = %e, "worker close error during drain");
            }
        }
        tracing::info!(claimed = ?self.claimed, "worker runtime drained");
    }
}
