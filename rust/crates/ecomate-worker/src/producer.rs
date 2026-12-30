//! BullMQ job producer (wave 5 lane B): the enqueue side of the
//! vendored bullmq-official client, wire-identical to Node
//! producers so Node/Rust workers consume each other's jobs during
//! coexistence (BULLMQ-SPIKE.md). Node default job options on every
//! add: attempts 3, exponential backoff 2000ms, removeOnComplete
//! 100, removeOnFail 1000 (WORKER-QUEUES.md).
//!
//! Queues are created lazily on first use and cached; a Redis
//! outage surfaces as an error to the caller, never a fake enqueue.

use std::collections::HashMap;
use std::sync::Arc;

use bullmq::Queue;
use bullmq::options::{QueueOptions, RedisConnectionOptions};
use bullmq::types::{BackoffStrategy, RemoveOnFinish};
use serde_json::{Value, json};
use tokio::sync::Mutex;

use crate::queues::{EmailJob, InboxSendJob};
use crate::runtime::redis_url_from_env;

/// Node producer defaults (WORKER-QUEUES.md), applied per job.
pub const DEFAULT_ATTEMPTS: u32 = 3;
/// Node exponential backoff base (ms).
pub const DEFAULT_BACKOFF_MS: u64 = 2000;
/// Node removeOnComplete keep count.
pub const DEFAULT_REMOVE_ON_COMPLETE: usize = 100;
/// Node removeOnFail keep count.
pub const DEFAULT_REMOVE_ON_FAIL: usize = 1000;
/// Marketing producer override (queues/envelope.rs MarketingJob:
/// attempts 2, exponential backoff 60s).
pub const MARKETING_ATTEMPTS: u32 = 2;
/// Marketing producer override backoff base (ms).
pub const MARKETING_BACKOFF_MS: u64 = 60_000;

/// (attempts, backoff_ms) Node producer options per queue.
pub fn job_options_for(queue_name: &str) -> (u32, u64) {
    if queue_name == "marketing" {
        (MARKETING_ATTEMPTS, MARKETING_BACKOFF_MS)
    } else {
        (DEFAULT_ATTEMPTS, DEFAULT_BACKOFF_MS)
    }
}

/// Lazy BullMQ producer over one Redis URL.
#[derive(Clone)]
pub struct JobProducer {
    redis_url: String,
    queues: Arc<Mutex<HashMap<String, Queue>>>,
}

impl JobProducer {
    /// Producer for an explicit Redis URL.
    pub fn new(redis_url: String) -> Self {
        Self {
            redis_url,
            queues: Arc::new(Mutex::new(HashMap::new())),
        }
    }

    /// Producer from the Node env contract (REDIS_URL, else
    /// REDIS_HOST/PORT/PASSWORD — same as the worker runtime).
    pub fn from_env() -> Self {
        Self::new(redis_url_from_env())
    }

    async fn queue(&self, name: &str) -> Result<Queue, String> {
        let mut queues = self.queues.lock().await;
        if let Some(queue) = queues.get(name) {
            return Ok(queue.clone());
        }
        let opts = QueueOptions {
            connection: RedisConnectionOptions {
                url: self.redis_url.clone(),
                ..Default::default()
            },
            ..Default::default()
        };
        let queue = Queue::with_options(name, opts)
            .await
            .map_err(|e| format!("bullmq queue {name} connect failed: {e}"))?;
        queues.insert(name.to_owned(), queue.clone());
        Ok(queue)
    }

    /// Enqueue one job with Node default options; returns job id.
    pub async fn enqueue(
        &self,
        queue_name: &str,
        job_name: &str,
        data: Value,
    ) -> Result<String, String> {
        self.enqueue_with_id(queue_name, job_name, data, None).await
    }

    /// Enqueue with a Node-style custom job id (`:` sanitized to
    /// `-`, BullMQ key separator rule — sync-queues.service.ts).
    pub async fn enqueue_with_id(
        &self,
        queue_name: &str,
        job_name: &str,
        data: Value,
        job_id: Option<&str>,
    ) -> Result<String, String> {
        let (attempts, backoff_ms) = job_options_for(queue_name);
        self.enqueue_with_options(queue_name, job_name, data, job_id, attempts, backoff_ms)
            .await
    }

    /// Generic BullMQ enqueue (wave 25): any Node queue/job name
    /// with Node payload + jobId (`:` sanitized to `-`); producer
    /// options per queue (marketing override, else Node defaults).
    pub async fn enqueue_job(
        &self,
        queue_name: &str,
        job_name: &str,
        data: Value,
        job_id: &str,
    ) -> Result<String, String> {
        self.enqueue_with_id(queue_name, job_name, data, Some(job_id))
            .await
    }

    /// Enqueue with explicit attempts/backoff (Node per-job
    /// overrides); removeOnComplete/Fail stay Node defaults.
    pub async fn enqueue_with_options(
        &self,
        queue_name: &str,
        job_name: &str,
        data: Value,
        job_id: Option<&str>,
        attempts: u32,
        backoff_ms: u64,
    ) -> Result<String, String> {
        let queue = self.queue(queue_name).await?;
        let mut builder = queue.add(job_name, data);
        if let Some(id) = job_id {
            builder = builder.job_id(id.replace(':', "-"));
        }
        let job = builder
            .attempts(attempts)
            .backoff(BackoffStrategy::Exponential(backoff_ms))
            .remove_on_complete(RemoveOnFinish::Count(DEFAULT_REMOVE_ON_COMPLETE))
            .remove_on_fail(RemoveOnFinish::Count(DEFAULT_REMOVE_ON_FAIL))
            .await
            .map_err(|e| format!("bullmq enqueue {queue_name}/{job_name} failed: {e}"))?;
        Ok(job.id().to_string())
    }

    /// `inbox-send` queue: provider send for one QUEUED message.
    /// Payload is the Node `InboxSendJob` {tenantId, messageId}.
    pub async fn enqueue_inbox_send(
        &self,
        tenant_id: &str,
        message_id: &str,
        queued_generation: &str,
    ) -> Result<String, String> {
        let data = serde_json::to_value(InboxSendJob {
            tenant_id: tenant_id.to_owned(),
            message_id: message_id.to_owned(),
            extra: Default::default(),
        })
        .map_err(|e| format!("inbox-send payload encode failed: {e}"))?;
        // Deterministic per queueing: socket+HTTP duplicate
        // enqueues collapse to one job; a retry carries a new
        // generation, so the retained failed job never blocks it.
        let job_id = format!("inbox-send:{tenant_id}:{message_id}:{queued_generation}");
        self.enqueue_with_id("inbox-send", "send", data, Some(&job_id))
            .await
    }

    /// `email` queue: Node `EmailJob` payload verbatim.
    pub async fn enqueue_email(&self, job: &EmailJob) -> Result<String, String> {
        let data =
            serde_json::to_value(job).map_err(|e| format!("email payload encode failed: {e}"))?;
        self.enqueue("email", "send-email", data).await
    }

    /// Store sync enqueue (wave 16): Node triggerStoreSync /
    /// stockSync / triggerSyncAll shapes. Caller creates the
    /// SyncRun row first; payload carries tenantId (tenantJobPayload).
    /// kind: sync | sync-product | stock-sync | sync-all.
    pub async fn enqueue_store_sync(
        &self,
        tenant_id: &str,
        store_id: &str,
        kind: &str,
        run_id: &str,
    ) -> Result<String, String> {
        let (queue, job_name, data, job_id) = store_sync_job(tenant_id, store_id, kind, run_id)?;
        self.enqueue_with_id(queue, job_name, data, Some(&job_id))
            .await
    }

    /// Product-import pages (wave 25): one `import-page` job per
    /// page on `store-product-import`, Node payload + jobId
    /// `import-page-{batchRunId}-{pageIndex}`. Sequential; first
    /// failure aborts (caller surfaces queue-unavailable).
    pub async fn enqueue_import_pages(
        &self,
        tenant_id: &str,
        store_id: &str,
        batch_run_id: &str,
        pages: &[Value],
    ) -> Result<(), String> {
        for (idx, page) in pages.iter().enumerate() {
            let (queue, job_name, data, job_id) =
                import_page_job(tenant_id, store_id, batch_run_id, idx, page);
            self.enqueue_job(queue, job_name, data, &job_id).await?;
        }
        Ok(())
    }

    /// Node TenantDataService.removeTenantJobs: scan every
    /// registered queue's waiting/delayed/paused/waiting-children
    /// jobs (page 1000, max 100 pages, offset advances only past
    /// pages with no tenant jobs) and remove this tenant's.
    /// Best-effort per queue: failures log and continue, removals
    /// already counted stay. Active/completed/failed untouched.
    pub async fn remove_tenant_jobs(&self, tenant_id: &str) -> usize {
        let mut removed = 0usize;
        for spec in crate::queues::REGISTRY {
            match self.remove_tenant_jobs_in_queue(spec.name, tenant_id).await {
                Ok(count) => removed += count,
                Err(error) => {
                    tracing::warn!(
                        queue = spec.name,
                        tenant = %tenant_id,
                        %error,
                        "queue cleanup failed during tenant purge"
                    );
                }
            }
        }
        removed
    }

    async fn remove_tenant_jobs_in_queue(
        &self,
        queue_name: &str,
        tenant_id: &str,
    ) -> Result<usize, String> {
        let queue = self.queue(queue_name).await?;
        let types = ["waiting", "delayed", "paused", "waiting-children"];
        let mut removed = 0usize;
        let mut start: i64 = 0;
        for _page in 0..100 {
            let jobs = queue
                .get_jobs(&types, start, start + 999, true)
                .await
                .map_err(|e| format!("bullmq getJobs {queue_name} failed: {e}"))?;
            if jobs.is_empty() {
                break;
            }
            let page_len = jobs.len();
            let mut removed_in_page = 0usize;
            for job in &jobs {
                if job.data().get("tenantId").and_then(Value::as_str) == Some(tenant_id) {
                    // Node job.remove() throws on failure and the
                    // per-queue catch keeps prior removals; a
                    // locked job (Ok(false)) still counts in Node
                    // only when remove resolves — mirror that.
                    queue
                        .remove(job.id())
                        .await
                        .map_err(|e| format!("bullmq remove {queue_name} failed: {e}"))?;
                    removed += 1;
                    removed_in_page += 1;
                }
            }
            if removed_in_page == 0 {
                start += page_len as i64;
            }
            if page_len < 1000 {
                break;
            }
        }
        Ok(removed)
    }

    /// Fire-and-forget inbox-send enqueue for HTTP/socket seams:
    /// spawns the add, logs failures with ids only (never body).
    /// A failed enqueue leaves the QUEUED row for the stuck-send
    /// sweep heal (Node D4), same as an absent seam.
    pub fn spawn_inbox_send(
        &self,
        tenant_id: String,
        message_id: String,
        queued_generation: String,
    ) {
        let producer = self.clone();
        tokio::spawn(async move {
            match producer
                .enqueue_inbox_send(&tenant_id, &message_id, &queued_generation)
                .await
            {
                Ok(job_id) => {
                    tracing::debug!(tenant = %tenant_id, message = %message_id, job = %job_id, "inbox-send enqueued");
                }
                Err(error) => {
                    tracing::warn!(tenant = %tenant_id, message = %message_id, %error, "inbox-send enqueue failed; QUEUED row awaits sweep");
                }
            }
        });
    }
}

/// Pure Node mapping for store-sync kinds: (queue, job name,
/// payload, job id). sync-all payload is the batch run; per-store
/// child runs are the caller's fan-out (sync-ops syncAll).
pub fn store_sync_job(
    tenant_id: &str,
    store_id: &str,
    kind: &str,
    run_id: &str,
) -> Result<(&'static str, &'static str, Value, String), String> {
    match kind {
        "sync" | "sync-product" => Ok((
            "store-product-sync",
            "store-sync",
            json!({"tenantId": tenant_id, "runId": run_id, "storeId": store_id}),
            format!("store-sync:{run_id}"),
        )),
        "stock-sync" => Ok((
            "store-stock-sync",
            "stock-store-sweep",
            json!({"tenantId": tenant_id, "runId": run_id, "storeId": store_id}),
            format!("stock-sweep:{store_id}:{run_id}"),
        )),
        "sync-all" => Ok((
            "store-product-sync",
            "sync-all",
            json!({"tenantId": tenant_id, "batchRunId": run_id, "scope": "PRODUCT"}),
            format!("sync-all:{run_id}"),
        )),
        other => Err(format!("unknown store sync kind: {other}")),
    }
}

/// Pure Node mapping for one import page: (queue, job name,
/// payload, job id).
pub fn import_page_job(
    tenant_id: &str,
    store_id: &str,
    batch_run_id: &str,
    page_index: usize,
    decisions: &Value,
) -> (&'static str, &'static str, Value, String) {
    (
        "store-product-import",
        "import-page",
        json!({"tenantId": tenant_id, "batchRunId": batch_run_id,
               "storeId": store_id, "pageIndex": page_index,
               "decisions": decisions}),
        format!("import-page-{batch_run_id}-{page_index}"),
    )
}

/// Inbox-send payload shape check (pure; golden for the wire).
pub fn inbox_send_payload(tenant_id: &str, message_id: &str) -> Value {
    json!({ "tenantId": tenant_id, "messageId": message_id })
}

#[cfg(test)]
#[allow(clippy::panic, clippy::expect_used, clippy::unwrap_used)]
mod tests {
    use super::*;

    #[test]
    fn node_defaults_pinned() {
        assert_eq!(DEFAULT_ATTEMPTS, 3);
        assert_eq!(DEFAULT_BACKOFF_MS, 2000);
        assert_eq!(DEFAULT_REMOVE_ON_COMPLETE, 100);
        assert_eq!(DEFAULT_REMOVE_ON_FAIL, 1000);
    }

    #[test]
    fn store_sync_mapping_node_shapes() {
        let (q, j, d, id) = store_sync_job("t1", "s1", "sync", "r1").unwrap();
        assert_eq!((q, j), ("store-product-sync", "store-sync"));
        assert_eq!(d, json!({"tenantId":"t1","runId":"r1","storeId":"s1"}));
        assert_eq!(id, "store-sync:r1");
        let (q, j, _, id) = store_sync_job("t1", "s1", "stock-sync", "r1").unwrap();
        assert_eq!((q, j), ("store-stock-sync", "stock-store-sweep"));
        assert_eq!(id, "stock-sweep:s1:r1");
        assert!(store_sync_job("t1", "s1", "nope", "r1").is_err());
    }

    #[test]
    fn import_page_mapping_and_marketing_options() {
        let (q, j, d, id) = import_page_job("t1", "s1", "b1", 2, &json!([{"a":1}]));
        assert_eq!((q, j), ("store-product-import", "import-page"));
        assert_eq!(
            d,
            json!({"tenantId":"t1","batchRunId":"b1","storeId":"s1",
                   "pageIndex":2,"decisions":[{"a":1}]})
        );
        assert_eq!(id, "import-page-b1-2");
        assert_eq!(job_options_for("marketing"), (2, 60_000));
        assert_eq!(job_options_for("store-product-sync"), (3, 2000));
    }

    #[test]
    fn inbox_send_payload_shape() {
        assert_eq!(
            inbox_send_payload("t1", "m1"),
            json!({ "tenantId": "t1", "messageId": "m1" })
        );
        let encoded = serde_json::to_value(InboxSendJob {
            tenant_id: "t1".into(),
            message_id: "m1".into(),
            extra: Default::default(),
        })
        .unwrap();
        assert_eq!(encoded, inbox_send_payload("t1", "m1"));
    }
}
