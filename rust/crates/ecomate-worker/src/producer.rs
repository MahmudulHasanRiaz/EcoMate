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

/// Lazy BullMQ producer over one Redis URL.
#[derive(Clone)]
pub struct JobProducer {
    redis_url: String,
    queues: Arc<Mutex<HashMap<&'static str, Queue>>>,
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

    async fn queue(&self, name: &'static str) -> Result<Queue, String> {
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
        queues.insert(name, queue.clone());
        Ok(queue)
    }

    /// Enqueue one job with Node default options; returns job id.
    pub async fn enqueue(
        &self,
        queue_name: &'static str,
        job_name: &str,
        data: Value,
    ) -> Result<String, String> {
        self.enqueue_with_id(queue_name, job_name, data, None).await
    }

    /// Enqueue with a Node-style custom job id (`:` sanitized to
    /// `-`, BullMQ key separator rule — sync-queues.service.ts).
    pub async fn enqueue_with_id(
        &self,
        queue_name: &'static str,
        job_name: &str,
        data: Value,
        job_id: Option<&str>,
    ) -> Result<String, String> {
        let queue = self.queue(queue_name).await?;
        let mut builder = queue.add(job_name, data);
        if let Some(id) = job_id {
            builder = builder.job_id(id.replace(':', "-"));
        }
        let job = builder
            .attempts(DEFAULT_ATTEMPTS)
            .backoff(BackoffStrategy::Exponential(DEFAULT_BACKOFF_MS))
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
    ) -> Result<String, String> {
        let data = serde_json::to_value(InboxSendJob {
            tenant_id: tenant_id.to_owned(),
            message_id: message_id.to_owned(),
            extra: Default::default(),
        })
        .map_err(|e| format!("inbox-send payload encode failed: {e}"))?;
        self.enqueue("inbox-send", "send", data).await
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

    /// Fire-and-forget inbox-send enqueue for HTTP/socket seams:
    /// spawns the add, logs failures with ids only (never body).
    /// A failed enqueue leaves the QUEUED row for the stuck-send
    /// sweep heal (Node D4), same as an absent seam.
    pub fn spawn_inbox_send(&self, tenant_id: String, message_id: String) {
        let producer = self.clone();
        tokio::spawn(async move {
            match producer.enqueue_inbox_send(&tenant_id, &message_id).await {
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
