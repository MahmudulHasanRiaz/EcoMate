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

impl ProcessError {
    pub fn into_bullmq(self) -> bullmq::Error {
        match self {
            Self::Unrecoverable(m) => bullmq::Error::Unrecoverable(m),
            Self::Retryable(m) => bullmq::Error::ProcessingError(m),
        }
    }
}

pub type BoxFuture<'a, T> = Pin<Box<dyn Future<Output = T> + Send + 'a>>;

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
        if self.stock_sync.is_some() {
            v.push("store-stock-sync");
        }
        v
    }

    /// Dispatch one job by queue name. Unknown queue = bug, fail
    /// unrecoverable so it surfaces instead of retry-looping.
    pub async fn process(
        &self,
        queue: &str,
        job_id: &str,
        data: &Value,
    ) -> Result<Value, ProcessError> {
        match queue {
            "email" => self.process_email(job_id, data).await,
            "tracking" => self.process_tracking(job_id, data).await,
            "store-stock-sync" => self.process_stock_sync(data).await,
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

fn envelope_unrecoverable(e: EnvelopeError) -> ProcessError {
    ProcessError::Unrecoverable(e.to_string())
}

/// Default return value shape when a seam reports plain success.
pub fn ok_value() -> Value {
    json!({ "ok": true, "by": "rust" })
}
