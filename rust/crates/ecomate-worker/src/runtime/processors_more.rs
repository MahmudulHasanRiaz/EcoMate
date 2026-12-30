//! Wave 7 processors: inbox-send, order-sms, courier-settlement-
//! import, import (fail-loud), backup, tenant-backup, media,
//! marketing, security-events, security-aggregate, metering.
//! Node evidence main `69d487c` (processor files read directly).
//! Payload validation + Node error semantics here; IO behind
//! seams the binary wires — absent seam never fake-succeeds.
//!
//! Task-name mapping note: no `order-events`, `courier-booking`
//! or `analytics-rollup` queue exists in Node (22-name registry);
//! nearest real queues are security-events, courier-settlement-
//! import and marketing/security-aggregate/metering. Store sync
//! queues (product-sync/order-ingest/order-push/reconcile/
//! maintenance/product-import/-images) remain unclaimed.

use serde_json::{Value, json};

use super::processors::{BoxFuture, JobContext, ProcessError, Processors, envelope_unrecoverable};
use crate::queues::{
    BackupJob, CourierSettlementImportJob, ImportJob, InboxSendJob, JobEnvelope, MarketingJob,
    MediaJob, OrderSmsJob, SecurityEventJob, TenantBackupJob,
};

/// Inbox IO seam (Node InboxChannelsService.attemptSend /
/// markFailed). Processor owns the last-attempt FAILED marking.
pub trait InboxSender: Send + Sync {
    fn attempt_send<'a>(
        &'a self,
        tenant_id: &'a str,
        message_id: &'a str,
    ) -> BoxFuture<'a, Result<Value, ProcessError>>;
    fn mark_failed<'a>(
        &'a self,
        tenant_id: &'a str,
        message_id: &'a str,
        reason: &'a str,
    ) -> BoxFuture<'a, Result<(), ProcessError>>;
    /// Stuck-QUEUED sweep heal (repeatable `stuck-sweep` job).
    fn sweep_stuck<'a>(&'a self) -> BoxFuture<'a, Result<Value, ProcessError>> {
        Box::pin(async {
            Err(ProcessError::Retryable(
                "inbox_sweep_not_wired: seam absent".into(),
            ))
        })
    }
}

/// Order-SMS IO seam (Node OrderSmsProcessor body): log load,
/// settled no-op, relay send + honest settling. Missing log must
/// return Unrecoverable `order_sms_log_missing: <logId>` (exact).
pub trait OrderSmsSender: Send + Sync {
    fn send<'a>(
        &'a self,
        job: &'a OrderSmsJob,
        attempt: u32,
        max_attempts: u32,
    ) -> BoxFuture<'a, Result<Value, ProcessError>>;
}

/// Courier settlement commit seam (Node imports.commit + stage +
/// releaseImportClaim). Already-imported conflict = success
/// inside the seam, exactly as Node treats it.
pub trait CourierSettlementImporter: Send + Sync {
    fn commit<'a>(
        &'a self,
        job: &'a CourierSettlementImportJob,
    ) -> BoxFuture<'a, Result<Value, ProcessError>>;
}

/// Platform backup action, dispatched exactly as Node
/// BackupJobProcessor.process (order matters).
#[derive(Debug, Clone, PartialEq)]
pub enum BackupAction {
    Reconcile,
    Restore(Value),
    MigrateLegacy(Value),
    Pipeline(String),
    Scheduled(String),
    /// Node falls through silently (job completes). Preserved.
    Noop,
}

impl BackupAction {
    pub fn from_job(name: &str, data: &Value, job: &BackupJob) -> Self {
        match job.operation.as_deref() {
            Some("reconcile") => Self::Reconcile,
            _ if name == "lifecycle-recovery" => Self::Reconcile,
            Some("restore") => Self::Restore(data.clone()),
            Some("migrate-legacy") => Self::MigrateLegacy(data.clone()),
            _ => match (&job.backup_id, job.kind.as_deref()) {
                (Some(id), _) if !id.is_empty() => Self::Pipeline(id.clone()),
                (_, Some("scheduled")) => {
                    Self::Scheduled(job.scope.clone().unwrap_or_else(|| "db_only".into()))
                }
                _ => Self::Noop,
            },
        }
    }
}

/// Platform backup IO seam (Node BackupService).
pub trait BackupRunner: Send + Sync {
    fn run<'a>(&'a self, action: &'a BackupAction) -> BoxFuture<'a, Result<Value, ProcessError>>;
}

/// Tenant backup IO seam (Node TenantBackupService.runBackup /
/// runRestore; one-running-per-tenant enforced inside).
pub trait TenantBackupRunner: Send + Sync {
    fn run<'a>(&'a self, job: &'a TenantBackupJob) -> BoxFuture<'a, Result<Value, ProcessError>>;
}

/// Media IO seam (Node derivative pipeline; missing media row =
/// skip success, non-image = ready-no-derivatives, inside seam).
pub trait MediaProcessor: Send + Sync {
    fn process_media<'a>(&'a self, job: &'a MediaJob)
    -> BoxFuture<'a, Result<Value, ProcessError>>;
    /// `recover` sweep job (every 300s, empty data, per-tenant).
    fn recover<'a>(&'a self) -> BoxFuture<'a, Result<Value, ProcessError>>;
}

/// Marketing sync seam (Node MarketingSyncService). Sweep =
/// scheduled sync-all with no tenant (runPerTenant in Node).
pub trait MarketingSyncer: Send + Sync {
    fn sync_all_tenant<'a>(
        &'a self,
        tenant_id: &'a str,
        force_insights: bool,
    ) -> BoxFuture<'a, Result<Value, ProcessError>>;
    fn sync_all_sweep<'a>(
        &'a self,
        force_insights: bool,
    ) -> BoxFuture<'a, Result<Value, ProcessError>>;
    fn sync_account<'a>(
        &'a self,
        tenant_id: &'a str,
        ad_account_id: &'a str,
        force_insights: bool,
    ) -> BoxFuture<'a, Result<Value, ProcessError>>;
}

/// Security event IO seam (Node SecurityEventProcessor body;
/// dedupKey unique-violation = already recorded, inside seam).
pub trait SecurityEventRecorder: Send + Sync {
    fn record<'a>(
        &'a self,
        job: &'a SecurityEventJob,
    ) -> BoxFuture<'a, Result<Value, ProcessError>>;
}

/// Security aggregate sweep seam (Node recalculateHourly 48h +
/// recalculateDaily 30d per tenant; idempotent).
pub trait SecurityAggregator: Send + Sync {
    fn recalculate<'a>(&'a self) -> BoxFuture<'a, Result<Value, ProcessError>>;
}

/// Storage gauge sweep seam (Node recordDailyGauge per ACTIVE
/// tenant for yesterday Dhaka; job name must be `storage-gauge`).
pub trait StorageGauge: Send + Sync {
    fn record_yesterday<'a>(&'a self) -> BoxFuture<'a, Result<Value, ProcessError>>;
}

fn parse<T: serde::de::DeserializeOwned>(data: &Value, what: &str) -> Result<T, ProcessError> {
    serde_json::from_value(data.clone())
        .map_err(|e| ProcessError::Unrecoverable(format!("{what}_payload_invalid: {e}")))
}

impl Processors {
    pub(crate) async fn process_inbox_send(
        &self,
        ctx: &JobContext,
        data: &Value,
    ) -> Result<Value, ProcessError> {
        let sender = self
            .inbox_send
            .as_ref()
            .ok_or_else(|| ProcessError::Retryable("inbox_sender_not_wired: seam absent".into()))?;
        if ctx.name == "stuck-sweep" {
            return sender.sweep_stuck().await;
        }
        JobEnvelope::parse(data).map_err(envelope_unrecoverable)?;
        let job: InboxSendJob = parse(data, "inbox_send")?;
        match sender.attempt_send(&job.tenant_id, &job.message_id).await {
            Ok(v) => Ok(v),
            Err(e) => {
                // Mark FAILED when no further attempt will run:
                // last attempt exhausted OR Unrecoverable (BullMQ
                // skips the remaining attempts, so attempt 1 of 3
                // is already final). Without the Unrecoverable
                // leg a provider-refused send (e.g. Meta cannot
                // fetch a voice attachment) stayed QUEUED until
                // the stuck sweep, and the app showed a generic
                // "still not delivered" instead of the reason.
                if matches!(e, ProcessError::Unrecoverable(_))
                    || ctx.attempt() >= ctx.max_attempts
                {
                    let reason = e.message().to_string();
                    if let Err(mark_err) = sender
                        .mark_failed(&job.tenant_id, &job.message_id, &reason)
                        .await
                    {
                        tracing::warn!(error = %mark_err.message(), "inbox markFailed failed");
                    }
                }
                Err(e)
            }
        }
    }

    pub(crate) async fn process_order_sms(
        &self,
        ctx: &JobContext,
        data: &Value,
    ) -> Result<Value, ProcessError> {
        let sender = self.order_sms.as_ref().ok_or_else(|| {
            ProcessError::Retryable("order_sms_sender_not_wired: seam absent".into())
        })?;
        JobEnvelope::parse(data).map_err(envelope_unrecoverable)?;
        let job: OrderSmsJob = parse(data, "order_sms")?;
        sender.send(&job, ctx.attempt(), ctx.max_attempts).await
    }

    pub(crate) async fn process_courier_settlement(
        &self,
        data: &Value,
    ) -> Result<Value, ProcessError> {
        let importer = self.courier_settlement.as_ref().ok_or_else(|| {
            ProcessError::Retryable("courier_settlement_not_wired: seam absent".into())
        })?;
        JobEnvelope::parse(data).map_err(envelope_unrecoverable)?;
        let job: CourierSettlementImportJob = parse(data, "courier_settlement_import")?;
        importer.commit(&job).await
    }

    /// Node `import` queue has no handler by design: fail loudly,
    /// non-retryably, exact message. No seam, no fake success.
    pub(crate) async fn process_import(
        &self,
        ctx: &JobContext,
        data: &Value,
    ) -> Result<Value, ProcessError> {
        let kind = data
            .get("type")
            .and_then(Value::as_str)
            .unwrap_or("undefined");
        tracing::error!(
            job_id = %ctx.id,
            kind,
            "Import job has no handler — failing loudly instead of silently dropping it"
        );
        // Validate shape for the log only; failure is identical.
        let _ = parse::<ImportJob>(data, "import");
        Err(ProcessError::Unrecoverable(format!(
            "import_not_implemented: no handler for import type {kind}"
        )))
    }

    pub(crate) async fn process_backup(
        &self,
        ctx: &JobContext,
        data: &Value,
    ) -> Result<Value, ProcessError> {
        let runner = self.backup.as_ref().ok_or_else(|| {
            ProcessError::Retryable("backup_runner_not_wired: seam absent".into())
        })?;
        let job: BackupJob = parse(data, "backup")?;
        let action = BackupAction::from_job(&ctx.name, data, &job);
        if action == BackupAction::Noop {
            tracing::warn!(job_id = %ctx.id, name = %ctx.name, "backup job matched no operation (Node silent noop)");
            return Ok(json!({ "ok": true, "noop": true }));
        }
        runner.run(&action).await
    }

    pub(crate) async fn process_tenant_backup(&self, data: &Value) -> Result<Value, ProcessError> {
        let runner = self.tenant_backup.as_ref().ok_or_else(|| {
            ProcessError::Retryable("tenant_backup_not_wired: seam absent".into())
        })?;
        JobEnvelope::parse(data).map_err(envelope_unrecoverable)?;
        let job: TenantBackupJob = parse(data, "tenant_backup")?;
        runner.run(&job).await
    }

    pub(crate) async fn process_media(
        &self,
        ctx: &JobContext,
        data: &Value,
    ) -> Result<Value, ProcessError> {
        let media = self.media.as_ref().ok_or_else(|| {
            ProcessError::Retryable("media_processor_not_wired: seam absent".into())
        })?;
        if ctx.name == "recover" {
            return media.recover().await;
        }
        JobEnvelope::parse(data).map_err(envelope_unrecoverable)?;
        let job: MediaJob = parse(data, "media")?;
        media.process_media(&job).await
    }

    pub(crate) async fn process_marketing(&self, data: &Value) -> Result<Value, ProcessError> {
        let syncer = self.marketing.as_ref().ok_or_else(|| {
            ProcessError::Retryable("marketing_syncer_not_wired: seam absent".into())
        })?;
        let job: MarketingJob = parse(data, "marketing")?;
        let force = job.force_insights.unwrap_or(false);
        // Node: scheduled sync-all without tenant = per-tenant sweep.
        if job.kind == "sync-all" && job.tenant_id.as_deref().is_none_or(str::is_empty) {
            return syncer.sync_all_sweep(force).await;
        }
        let tenant = job
            .tenant_id
            .as_deref()
            .filter(|s| !s.is_empty())
            .ok_or_else(|| ProcessError::Unrecoverable("job payload missing tenantId".into()))?;
        if job.kind == "sync-account"
            && let Some(account) = job.ad_account_id.as_deref().filter(|s| !s.is_empty())
        {
            return syncer.sync_account(tenant, account, force).await;
        }
        syncer.sync_all_tenant(tenant, force).await
    }

    pub(crate) async fn process_security_event(&self, data: &Value) -> Result<Value, ProcessError> {
        let recorder = self.security_events.as_ref().ok_or_else(|| {
            ProcessError::Retryable("security_event_recorder_not_wired: seam absent".into())
        })?;
        JobEnvelope::parse(data).map_err(envelope_unrecoverable)?;
        let job: SecurityEventJob = parse(data, "security_event")?;
        recorder.record(&job).await
    }

    pub(crate) async fn process_security_aggregate(&self) -> Result<Value, ProcessError> {
        let aggregator = self.security_aggregate.as_ref().ok_or_else(|| {
            ProcessError::Retryable("security_aggregator_not_wired: seam absent".into())
        })?;
        aggregator.recalculate().await
    }

    pub(crate) async fn process_metering(&self, ctx: &JobContext) -> Result<Value, ProcessError> {
        let gauge = self.metering.as_ref().ok_or_else(|| {
            ProcessError::Retryable("storage_gauge_not_wired: seam absent".into())
        })?;
        // Node: wrong job name returns silently (job completes).
        if ctx.name != "storage-gauge" {
            return Ok(json!({ "ok": true, "noop": true }));
        }
        gauge.record_yesterday().await
    }
}
