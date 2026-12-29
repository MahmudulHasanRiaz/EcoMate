//! Queue registry — exact port of Node main `69d487c` inventory
//! (`inventory/queues.csv`, INVENTORY.md): 22 queue names, 21
//! processors, all tenant backend, processors in `tenant-worker`
//! only (WORKER_MODE gating). Default job options from
//! `queue.module.ts`: attempts 3, exponential backoff 2000ms,
//! removeOnComplete 100, removeOnFail 1000. No custom BullMQ
//! prefix anywhere (default `bull:`), no queues in saas/auth.

use super::policy::{Backoff, JobOptions};

/// BullMQ rate limiter (`limiter: { max, duration }`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct RateLimit {
    pub max: u32,
    pub duration_ms: u64,
}

/// One queue's Node-parity specification.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct QueueSpec {
    pub name: &'static str,
    /// Worker concurrency per replica (BullMQ default 1).
    pub concurrency: u32,
    pub limiter: Option<RateLimit>,
    /// False only for `tracking-dlq` (registered, no processor).
    pub has_processor: bool,
    pub default_options: JobOptions,
}

const fn q(name: &'static str, concurrency: u32) -> QueueSpec {
    QueueSpec {
        name,
        concurrency,
        limiter: None,
        has_processor: true,
        default_options: JobOptions::NODE_DEFAULT,
    }
}

const fn limited(name: &'static str, concurrency: u32, max: u32) -> QueueSpec {
    QueueSpec {
        limiter: Some(RateLimit {
            max,
            duration_ms: 1000,
        }),
        ..q(name, concurrency)
    }
}

/// All 22 queues. Store-sync limiters from `sync.processors.ts`.
pub const REGISTRY: &[QueueSpec] = &[
    q("tracking", 25),
    QueueSpec {
        has_processor: false,
        ..q("tracking-dlq", 1)
    },
    q("email", 20),
    limited("store-stock-sync", 10, 30),
    limited("store-product-sync", 5, 20),
    limited("store-order-ingest", 5, 20),
    limited("store-order-push", 5, 20),
    q("store-product-import-images", 5),
    q("store-product-import", 2),
    limited("store-reconcile", 2, 5),
    q("tenant-backup", 2),
    limited("store-maintenance", 1, 2),
    // Node ran concurrency 1: every tenant/channel provider call
    // serialised behind the slowest Graph request (15s timeout),
    // so a burst of replies queued seconds behind each other.
    // Raised to 10 with claim safety in the body: a per-conversation
    // Redis lock (bodies_inbox) serialises same-thread sends in
    // job order and makes duplicate jobs (socket+HTTP race enqueue)
    // settle-skip instead of double-sending to the provider.
    q("inbox-send", 10),
    q("import", 1),
    q("media", 1),
    q("marketing", 1),
    q("order-sms", 1),
    q("courier-settlement-import", 1),
    QueueSpec {
        // backup.service.ts: attempts 3 exp 2000 (same as default),
        // jobId `backup-{id}`; restore attempts 1, legacy-migrate
        // attempts 100 fixed 60s — per-job overrides, see policy.
        default_options: JobOptions {
            backoff: Backoff::Exponential { delay_ms: 2000 },
            ..JobOptions::NODE_DEFAULT
        },
        ..q("backup", 1)
    },
    q("security-events", 1),
    q("security-aggregate", 1),
    q("metering", 1),
];

/// Look up a queue spec by exact BullMQ name.
pub fn spec(name: &str) -> Option<&'static QueueSpec> {
    REGISTRY.iter().find(|q| q.name == name)
}
