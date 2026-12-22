//! Typed job envelopes for the top queues. Payload JSON is the
//! Node contract (BullMQ stores `data` as JSON in the job hash):
//! field names must match Node exactly, unknown fields are kept
//! via `extra` so a Node producer's newer field never breaks a
//! Rust consumer during coexistence.

use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};

/// Envelope parse/validation failure — maps to Node
/// `UnrecoverableError` (a malformed payload never heals).
#[derive(Debug, thiserror::Error)]
pub enum EnvelopeError {
    #[error("job payload is not a JSON object")]
    NotObject,
    #[error("job payload missing tenantId")]
    MissingTenant,
    #[error("job payload invalid: {0}")]
    Invalid(String),
}

/// Generic envelope: every tenant job carries `tenantId`
/// (`TenantWorkerHost` guarantees it before `handle()` runs).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct JobEnvelope {
    #[serde(rename = "tenantId")]
    pub tenant_id: String,
    #[serde(flatten)]
    pub extra: Map<String, Value>,
}

impl JobEnvelope {
    pub fn parse(data: &Value) -> Result<Self, EnvelopeError> {
        let obj = data.as_object().ok_or(EnvelopeError::NotObject)?;
        if !obj
            .get("tenantId")
            .and_then(Value::as_str)
            .is_some_and(|s| !s.is_empty())
        {
            return Err(EnvelopeError::MissingTenant);
        }
        serde_json::from_value(data.clone()).map_err(|e| EnvelopeError::Invalid(e.to_string()))
    }
}

/// `email` queue (concurrency 20): `EmailJob` —
/// to/subject/context{html,content,text}/tenantId
/// (email-queue.processor.ts). Idempotency: relay consume is
/// keyed on the BullMQ job id, so retries never double-charge.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct EmailJob {
    #[serde(rename = "tenantId")]
    pub tenant_id: String,
    pub to: String,
    #[serde(default)]
    pub subject: Option<String>,
    #[serde(default)]
    pub context: Option<EmailContext>,
    #[serde(flatten)]
    pub extra: Map<String, Value>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct EmailContext {
    #[serde(default)]
    pub html: Option<String>,
    #[serde(default)]
    pub content: Option<String>,
    #[serde(default)]
    pub text: Option<String>,
    #[serde(flatten)]
    pub extra: Map<String, Value>,
}

impl EmailJob {
    /// Node: `html = context?.html || context?.content || ''`.
    pub fn html(&self) -> &str {
        self.context
            .as_ref()
            .and_then(|c| c.html.as_deref().filter(|s| !s.is_empty()))
            .or_else(|| self.context.as_ref().and_then(|c| c.content.as_deref()))
            .unwrap_or("")
    }
}

/// `tracking` queue (concurrency 25): `DispatchJob`. Field set
/// beyond tenantId not yet extracted — kept in `extra` until the
/// tracking module port pins it (see WORKER-QUEUES.md unknowns).
pub type TrackingJob = JobEnvelope;

/// `store-stock-sync` queue (concurrency 10, limiter 30/1000ms):
/// inline payload in Node, not yet extracted — `extra` carries it.
pub type StockSyncJob = JobEnvelope;

/// `inbox-send` queue (concurrency 1): `InboxSendJob`
/// {tenantId, messageId} (inbox-send.processor.ts).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct InboxSendJob {
    #[serde(rename = "tenantId")]
    pub tenant_id: String,
    #[serde(rename = "messageId")]
    pub message_id: String,
    #[serde(flatten)]
    pub extra: Map<String, Value>,
}

/// `backup` queue: `BackupJobData` {operation, backupId, scope,
/// type}; jobId `backup-{backupId}` (dedupe), restore
/// `restore-{backupId}-{uuid}` attempts 1.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct BackupJob {
    #[serde(default)]
    pub operation: Option<String>,
    #[serde(default, rename = "backupId")]
    pub backup_id: Option<String>,
    #[serde(default)]
    pub scope: Option<String>,
    #[serde(default, rename = "type")]
    pub kind: Option<String>,
    #[serde(flatten)]
    pub extra: Map<String, Value>,
}

impl BackupJob {
    /// Node dedupe jobId for a backup run.
    pub fn dedupe_job_id(backup_id: &str) -> String {
        format!("backup-{backup_id}")
    }
}

/// `order-sms` queue: `OrderSmsJob` {tenantId, logId}
/// (order-sms.service.ts). Log row is record of truth; relay
/// idempotency reference = log id.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct OrderSmsJob {
    #[serde(rename = "tenantId")]
    pub tenant_id: String,
    #[serde(rename = "logId")]
    pub log_id: String,
    #[serde(flatten)]
    pub extra: Map<String, Value>,
}

/// `media` queue: `MediaJob` {tenantId, mediaId}
/// (media-queue.service.ts). Job name `recover` is the 5-minute
/// stuck-media sweep with empty data, no tenant.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct MediaJob {
    #[serde(rename = "tenantId")]
    pub tenant_id: String,
    #[serde(rename = "mediaId")]
    pub media_id: String,
    #[serde(flatten)]
    pub extra: Map<String, Value>,
}

/// `marketing` queue: `MarketingJob` {type, adAccountId?,
/// forceInsights?} (marketing-sync.processor.ts). The scheduled
/// `sync-all` system job carries NO tenantId (per-tenant sweep);
/// producer overrides: attempts 2, exp backoff 60s.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct MarketingJob {
    #[serde(default, rename = "tenantId")]
    pub tenant_id: Option<String>,
    #[serde(rename = "type")]
    pub kind: String,
    #[serde(default, rename = "adAccountId")]
    pub ad_account_id: Option<String>,
    #[serde(default, rename = "forceInsights")]
    pub force_insights: Option<bool>,
    #[serde(flatten)]
    pub extra: Map<String, Value>,
}

/// `courier-settlement-import` queue: {tenantId, invoiceId,
/// actor, previousState}; jobId `cs-commit-<invoiceId>` dedupe,
/// commit() replay-safe (courier-settlement-import.processor.ts).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct CourierSettlementImportJob {
    #[serde(rename = "tenantId")]
    pub tenant_id: String,
    #[serde(rename = "invoiceId")]
    pub invoice_id: String,
    #[serde(default)]
    pub actor: Option<String>,
    #[serde(default, rename = "previousState")]
    pub previous_state: Option<String>,
    #[serde(flatten)]
    pub extra: Map<String, Value>,
}

/// `tenant-backup` queue (concurrency 2): {operation, backupId,
/// tenantId} (tenant-backup.service.ts). Anything not `restore`
/// runs backup in Node — preserved, not "fixed".
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct TenantBackupJob {
    #[serde(rename = "tenantId")]
    pub tenant_id: String,
    pub operation: String,
    #[serde(rename = "backupId")]
    pub backup_id: String,
    #[serde(flatten)]
    pub extra: Map<String, Value>,
}

/// `import` queue: `ImportJob` {type: products|orders, filePath,
/// userId, tenantId}. Node has NO handler — processor fails
/// Unrecoverable `import_not_implemented` loudly (real imports
/// live on store-product-import / courier-settlement-import).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ImportJob {
    #[serde(rename = "tenantId")]
    pub tenant_id: String,
    #[serde(rename = "type")]
    pub kind: String,
    #[serde(default, rename = "filePath")]
    pub file_path: Option<String>,
    #[serde(default, rename = "userId")]
    pub user_id: Option<String>,
    #[serde(flatten)]
    pub extra: Map<String, Value>,
}

/// `security-events` queue: `EventJobData` (security-event
/// .processor.ts) — id/dedupKey/eventType pinned, rest in extra.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct SecurityEventJob {
    #[serde(rename = "tenantId")]
    pub tenant_id: String,
    pub id: String,
    #[serde(rename = "dedupKey")]
    pub dedup_key: String,
    #[serde(rename = "eventType")]
    pub event_type: String,
    #[serde(flatten)]
    pub extra: Map<String, Value>,
}
