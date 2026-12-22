//! First three processors (email / tracking / store-stock-sync).
//! Payload validation + Node error semantics live here; the actual
//! IO (SMTP relay, provider dispatch, store sync) sits behind
//! seams the binary wires — a seam that is absent fails retryable,
//! never fake-succeeds.

use std::future::Future;
use std::pin::Pin;
use std::sync::Arc;

use serde_json::{Value, json};

use crate::queues::{EmailJob, EnvelopeError, JobEnvelope};

/// Processor failure: maps to BullMQ retry vs UnrecoverableError.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ProcessError {
    /// Node `UnrecoverableError`: skip remaining attempts.
    Unrecoverable(String),
    /// Regular throw: retry on the backoff ladder.
    Retryable(String),
}

impl From<ecomate_db::DbError> for ProcessError {
    fn from(e: ecomate_db::DbError) -> Self {
        Self::Retryable(format!("db_unavailable: {e}"))
    }
}

impl ProcessError {
    pub fn message(&self) -> &str {
        match self {
            Self::Unrecoverable(m) | Self::Retryable(m) => m,
        }
    }

    pub fn into_bullmq(self) -> bullmq::Error {
        match self {
            Self::Unrecoverable(m) => bullmq::Error::Unrecoverable(m),
            Self::Retryable(m) => bullmq::Error::ProcessingError(m),
        }
    }
}

pub type BoxFuture<'a, T> = Pin<Box<dyn Future<Output = T> + Send + 'a>>;

/// BullMQ job identity Node processors read: name (media recover /
/// backup lifecycle-recovery / metering storage-gauge dispatch),
/// attemptsMade + opts.attempts (inbox last-attempt marking).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct JobContext {
    pub id: String,
    pub name: String,
    pub attempts_made: u32,
    pub max_attempts: u32,
}

impl JobContext {
    /// 1-based current attempt (Node `job.attemptsMade + 1`).
    pub fn attempt(&self) -> u32 {
        self.attempts_made + 1
    }
}

/// Email IO seam (Node SmtpSettingsService resolve + BYO/relay).
pub trait EmailSender: Send + Sync {
    fn send<'a>(
        &'a self,
        job: &'a EmailJob,
        reference: &'a str,
    ) -> BoxFuture<'a, Result<Value, ProcessError>>;
}

/// Tracking IO seam (Node TrackingDispatcherService.process).
pub trait TrackingDispatcher: Send + Sync {
    fn dispatch<'a>(
        &'a self,
        job: &'a TrackingDispatchJob,
        job_id: &'a str,
    ) -> BoxFuture<'a, Result<Value, ProcessError>>;
}

/// Store stock-sync IO seam (Node StockStatusSyncService).
pub trait StockSyncer: Send + Sync {
    fn sync<'a>(&'a self, job: &'a JobEnvelope) -> BoxFuture<'a, Result<Value, ProcessError>>;
}

/// `tracking` DispatchJob: {tenantId, snapshotId, outboxId,
/// attemptCount} (tracking-dispatcher.processor.ts).
#[derive(Debug, Clone, PartialEq, serde::Deserialize)]
pub struct TrackingDispatchJob {
    #[serde(rename = "tenantId")]
    pub tenant_id: String,
    #[serde(rename = "snapshotId")]
    pub snapshot_id: String,
    #[serde(rename = "outboxId")]
    pub outbox_id: String,
    #[serde(default, rename = "attemptCount")]
    pub attempt_count: u32,
    #[serde(flatten)]
    pub extra: serde_json::Map<String, Value>,
}

/// Registered processor set. Only queues with a seam present are
/// claimed by the runtime — unimplemented queues stay Node's.
#[derive(Default, Clone)]
pub struct Processors {
    pub email: Option<Arc<dyn EmailSender>>,
    pub tracking: Option<Arc<dyn TrackingDispatcher>>,
    pub stock_sync: Option<Arc<dyn StockSyncer>>,
    // Wave 7 seams (processors_more.rs).
    pub inbox_send: Option<Arc<dyn super::processors_more::InboxSender>>,
    pub order_sms: Option<Arc<dyn super::processors_more::OrderSmsSender>>,
    pub courier_settlement: Option<Arc<dyn super::processors_more::CourierSettlementImporter>>,
    pub backup: Option<Arc<dyn super::processors_more::BackupRunner>>,
    pub tenant_backup: Option<Arc<dyn super::processors_more::TenantBackupRunner>>,
    pub media: Option<Arc<dyn super::processors_more::MediaProcessor>>,
    pub marketing: Option<Arc<dyn super::processors_more::MarketingSyncer>>,
    pub security_events: Option<Arc<dyn super::processors_more::SecurityEventRecorder>>,
    pub security_aggregate: Option<Arc<dyn super::processors_more::SecurityAggregator>>,
    pub metering: Option<Arc<dyn super::processors_more::StorageGauge>>,
    /// Wave 17 store-sync seam (8 queues incl. stock fan-out).
    pub store_sync: Option<Arc<dyn super::processors_store::StoreSyncer>>,
    /// Claim `import` to fail jobs loudly exactly as Node does.
    /// Opt-in: stealing the queue is a cutover decision.
    pub import_fail_loud: bool,
    /// Wave28: claim all 8 store queues only when every body is
    /// ported. Default false = product+stock only; the other 6
    /// (order-ingest/order-push/product-import/-images/
    /// reconcile/maintenance) stay unclaimed, never retry-burned.
    pub store_claim_all: bool,
}

impl Processors {
    /// Queue names this set will claim, registry order.
    pub fn claimed_queues(&self) -> Vec<&'static str> {
        let mut v = Vec::new();
        if self.tracking.is_some() {
            v.push("tracking");
        }
        if self.email.is_some() {
            v.push("email");
        }
        if self.stock_sync.is_some() || self.store_sync.is_some() {
            v.push("store-stock-sync");
        }
        if self.store_sync.is_some() {
            v.push("store-product-sync");
            if self.store_claim_all {
                for q in super::processors_store::STORE_QUEUES {
                    if q != "store-stock-sync" && q != "store-product-sync" {
                        v.push(q);
                    }
                }
            }
        }
        if self.tenant_backup.is_some() {
            v.push("tenant-backup");
        }
        if self.inbox_send.is_some() {
            v.push("inbox-send");
        }
        if self.import_fail_loud {
            v.push("import");
        }
        if self.media.is_some() {
            v.push("media");
        }
        if self.marketing.is_some() {
            v.push("marketing");
        }
        if self.order_sms.is_some() {
            v.push("order-sms");
        }
        if self.courier_settlement.is_some() {
            v.push("courier-settlement-import");
        }
        if self.backup.is_some() {
            v.push("backup");
        }
        if self.security_events.is_some() {
            v.push("security-events");
        }
        if self.security_aggregate.is_some() {
            v.push("security-aggregate");
        }
        if self.metering.is_some() {
            v.push("metering");
        }
        v
    }

    /// Dispatch one job by queue name. Unknown queue = bug, fail
    /// unrecoverable so it surfaces instead of retry-looping.
    pub async fn process(
        &self,
        queue: &str,
        ctx: &JobContext,
        data: &Value,
    ) -> Result<Value, ProcessError> {
        match queue {
            "email" => self.process_email(&ctx.id, data).await,
            "tracking" => self.process_tracking(&ctx.id, data).await,
            "store-stock-sync" if self.store_sync.is_some() => {
                self.process_store_sync("store-stock-sync", ctx, data).await
            }
            "store-stock-sync" => self.process_stock_sync(data).await,
            "store-product-sync" => {
                self.process_store_sync("store-product-sync", ctx, data)
                    .await
            }
            "store-order-ingest" => {
                self.process_store_sync("store-order-ingest", ctx, data)
                    .await
            }
            "store-order-push" => self.process_store_sync("store-order-push", ctx, data).await,
            "store-product-import" => {
                self.process_store_sync("store-product-import", ctx, data)
                    .await
            }
            "store-product-import-images" => {
                self.process_store_sync("store-product-import-images", ctx, data)
                    .await
            }
            "store-reconcile" => self.process_store_sync("store-reconcile", ctx, data).await,
            "store-maintenance" => {
                self.process_store_sync("store-maintenance", ctx, data)
                    .await
            }
            "inbox-send" => self.process_inbox_send(ctx, data).await,
            "order-sms" => self.process_order_sms(ctx, data).await,
            "courier-settlement-import" => self.process_courier_settlement(data).await,
            "import" => self.process_import(ctx, data).await,
            "backup" => self.process_backup(ctx, data).await,
            "tenant-backup" => self.process_tenant_backup(data).await,
            "media" => self.process_media(ctx, data).await,
            "marketing" => self.process_marketing(data).await,
            "security-events" => self.process_security_event(data).await,
            "security-aggregate" => self.process_security_aggregate().await,
            "metering" => self.process_metering(ctx).await,
            other => Err(ProcessError::Unrecoverable(format!(
                "no_rust_processor: queue {other} is not claimed by the Rust worker"
            ))),
        }
    }

    async fn process_email(&self, job_id: &str, data: &Value) -> Result<Value, ProcessError> {
        let sender = self
            .email
            .as_ref()
            .ok_or_else(|| ProcessError::Retryable("email_sender_not_wired: seam absent".into()))?;
        // Node defensive branch, exact message.
        if data
            .get("tenantId")
            .and_then(Value::as_str)
            .is_none_or(|s| s.is_empty())
        {
            return Err(ProcessError::Unrecoverable(
                "smtp_not_configured: queue job is missing tenantId".into(),
            ));
        }
        let job: EmailJob = serde_json::from_value(data.clone()).map_err(|e| {
            ProcessError::Unrecoverable(format!("smtp_config_invalid: bad email payload: {e}"))
        })?;
        sender.send(&job, job_id).await
    }

    async fn process_tracking(&self, job_id: &str, data: &Value) -> Result<Value, ProcessError> {
        let dispatcher = self.tracking.as_ref().ok_or_else(|| {
            ProcessError::Retryable("tracking_dispatcher_not_wired: seam absent".into())
        })?;
        JobEnvelope::parse(data).map_err(envelope_unrecoverable)?;
        let job: TrackingDispatchJob = serde_json::from_value(data.clone())
            .map_err(|e| ProcessError::Unrecoverable(format!("tracking_payload_invalid: {e}")))?;
        dispatcher.dispatch(&job, job_id).await
    }

    async fn process_stock_sync(&self, data: &Value) -> Result<Value, ProcessError> {
        let syncer = self
            .stock_sync
            .as_ref()
            .ok_or_else(|| ProcessError::Retryable("stock_syncer_not_wired: seam absent".into()))?;
        // Node fan-out ticks carry {fanOut:true} with no tenant;
        // manual triggers carry tenantId. Fan-out sweep is not
        // ported yet: fail retryable so the job is not lost.
        if data.get("fanOut").and_then(Value::as_bool) == Some(true)
            && data.get("tenantId").is_none()
        {
            return Err(ProcessError::Retryable(
                "stock_sync_fanout_not_ported: sweep stays on Node worker".into(),
            ));
        }
        let job = JobEnvelope::parse(data).map_err(envelope_unrecoverable)?;
        syncer.sync(&job).await
    }
}

pub(crate) fn envelope_unrecoverable(e: EnvelopeError) -> ProcessError {
    ProcessError::Unrecoverable(e.to_string())
}

/// Default return value shape when a seam reports plain success.
pub fn ok_value() -> Value {
    json!({ "ok": true, "by": "rust" })
}
