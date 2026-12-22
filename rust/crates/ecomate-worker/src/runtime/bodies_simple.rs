//! Wave28 bodies: security-events, security-aggregate,
//! metering (storage gauge), backup, tenant-backup.
//! Security/metering shapes from dashboard/entitlements read
//! SQL in ecomate-api (only evidence in tree); inserts use
//! evidenced columns only. Backup: reconcile leg is real
//! (orphan recovery over "BackupJob"); archive pipeline legs
//! fail Unrecoverable named — never fake a backup, never
//! retry-loop (Node archive layout not in evidence; see
//! WORKER-RUNTIME wave28 note).

use std::sync::Arc;

use ecomate_db::DbPool;
use serde_json::{Value, json};
use uuid::Uuid;

use super::bodies_common::{TenantSweep, db_retry, sweep_each, tenant_tx, tenant_uuid};
use super::processors::{BoxFuture, ProcessError};
use super::processors_more::{
    BackupAction, BackupRunner, SecurityAggregator, SecurityEventRecorder, StorageGauge,
    TenantBackupRunner,
};
use crate::queues::{SecurityEventJob, TenantBackupJob};

// ---------- security-events ----------

pub struct DbSecurityEvents {
    pub db: Arc<DbPool>,
}

impl SecurityEventRecorder for DbSecurityEvents {
    fn record<'a>(
        &'a self,
        job: &'a SecurityEventJob,
    ) -> BoxFuture<'a, Result<Value, ProcessError>> {
        Box::pin(async move {
            let tenant = tenant_uuid(&job.tenant_id)?;
            let extra = &job.extra;
            let s = |k: &str| extra.get(k).and_then(Value::as_str).map(str::to_string);
            // Evidenced columns only (security_dashboard reads).
            // severity/category/actorType are enum-typed in DDL;
            // bind text with casts guarded by payload presence:
            // absent optional fields stay NULL (defaults apply).
            let (id, event_type) = (job.id.clone(), job.event_type.clone());
            let (severity, category, source, actor) =
                (s("severity"), s("category"), s("source"), s("actorType"));
            let (ip, user_id, session_id, description) = (
                s("ipAddress"),
                s("userId"),
                s("sessionId"),
                s("description"),
            );
            let risk = extra.get("riskScore").and_then(Value::as_i64);
            let metadata = extra.get("metadata").cloned().unwrap_or_else(|| json!({}));
            let dedup = job.dedup_key.clone();
            tenant_tx(&self.db, tenant, |conn| {
                Box::pin(async move {
                    // ON CONFLICT DO NOTHING: dedupKey/PK unique
                    // violation = already recorded (seam contract).
                    let res = sqlx::query(
                        r#"INSERT INTO "SecurityEvent"
                             (tenant_id, id, "eventType", severity, category,
                              source, "actorType", "ipAddress", "userId",
                              "sessionId", description, "riskScore", metadata,
                              "dedupKey", "timestamp", "createdAt")
                           VALUES ($1::uuid, $2, $3,
                             $4::"SecurityEventSeverity", $5::"SecurityEventCategory",
                             $6, $7, $8, $9, $10, $11, $12, $13::jsonb, $14,
                             now(), now())
                           ON CONFLICT DO NOTHING"#,
                    )
                    .bind(tenant)
                    .bind(&id)
                    .bind(&event_type)
                    .bind(&severity)
                    .bind(&category)
                    .bind(&source)
                    .bind(&actor)
                    .bind(&ip)
                    .bind(&user_id)
                    .bind(&session_id)
                    .bind(&description)
                    .bind(risk)
                    .bind(&metadata)
                    .bind(&dedup)
                    .execute(&mut *conn)
                    .await;
                    match res {
                        Ok(r) => Ok(json!({"ok": true, "recorded": r.rows_affected() > 0})),
                        Err(e) => Err(db_retry(e)),
                    }
                })
            })
            .await
        })
    }
}

// ---------- security-aggregate ----------

pub struct DbSecurityAggregate {
    pub db: Arc<DbPool>,
    pub sweep: TenantSweep,
}

impl DbSecurityAggregate {
    async fn recalculate_tenant(&self, tenant: Uuid) -> Result<(), ProcessError> {
        tenant_tx(&self.db, tenant, |conn| {
            Box::pin(async move {
                // Hourly: rebuild trailing 48h buckets from source.
                sqlx::query(
                    r#"DELETE FROM "SecurityEventHourly"
                       WHERE tenant_id = $1::uuid
                         AND bucket >= date_trunc('hour', now() AT TIME ZONE 'UTC')
                                       - interval '48 hours'"#,
                )
                .bind(tenant)
                .execute(&mut *conn)
                .await
                .map_err(db_retry)?;
                sqlx::query(
                    r#"INSERT INTO "SecurityEventHourly"
                         (tenant_id, bucket, "eventType", severity, category, count)
                       SELECT tenant_id,
                              date_trunc('hour', "timestamp" AT TIME ZONE 'UTC'),
                              "eventType", severity, category, count(*)::int
                       FROM "SecurityEvent"
                       WHERE tenant_id = $1::uuid
                         AND "timestamp" >= now() - interval '48 hours'
                       GROUP BY tenant_id, 2, "eventType", severity, category"#,
                )
                .bind(tenant)
                .execute(&mut *conn)
                .await
                .map_err(db_retry)?;
                // Daily: rebuild trailing 30d.
                sqlx::query(
                    r#"DELETE FROM "SecurityEventDaily"
                       WHERE tenant_id = $1::uuid
                         AND date >= (now() AT TIME ZONE 'UTC')::date - 30"#,
                )
                .bind(tenant)
                .execute(&mut *conn)
                .await
                .map_err(db_retry)?;
                sqlx::query(
                    r#"INSERT INTO "SecurityEventDaily"
                         (tenant_id, date, "eventType", severity, category, count)
                       SELECT tenant_id,
                              ("timestamp" AT TIME ZONE 'UTC')::date,
                              "eventType", severity, category, count(*)::int
                       FROM "SecurityEvent"
                       WHERE tenant_id = $1::uuid
                         AND "timestamp" >= now() - interval '30 days'
                       GROUP BY tenant_id, 2, "eventType", severity, category"#,
                )
                .bind(tenant)
                .execute(&mut *conn)
                .await
                .map_err(db_retry)?;
                Ok(())
            })
        })
        .await
    }
}

impl SecurityAggregator for DbSecurityAggregate {
    fn recalculate<'a>(&'a self) -> BoxFuture<'a, Result<Value, ProcessError>> {
        Box::pin(async move {
            let tenants = self
                .sweep
                .tenants("worker-sweep-security-aggregate", None)
                .await?;
            let (ok, _) = sweep_each(&tenants, "security-aggregate", |t| {
                self.recalculate_tenant(t)
            })
            .await?;
            Ok(json!({"ok": true, "tenants": ok}))
        })
    }
}

// ---------- metering (storage gauge) ----------

pub struct DbStorageGauge {
    pub db: Arc<DbPool>,
    pub sweep: TenantSweep,
}

impl DbStorageGauge {
    async fn gauge_tenant(&self, tenant: Uuid) -> Result<i64, ProcessError> {
        tenant_tx(&self.db, tenant, |conn| {
            Box::pin(async move {
                // Yesterday in Asia/Dhaka (UTC+6, no DST).
                let bytes: i64 = sqlx::query_scalar(
                    r#"SELECT COALESCE(SUM(size), 0)::bigint FROM "Media"
                       WHERE tenant_id = $1::uuid"#,
                )
                .bind(tenant)
                .fetch_one(&mut *conn)
                .await
                .map_err(db_retry)?;
                sqlx::query(
                    r#"INSERT INTO "StorageDailyGauge"
                         (tenant_id, id, date, bytes, "createdAt", "updatedAt")
                       VALUES ($1::uuid, $2,
                         ((now() AT TIME ZONE 'Asia/Dhaka')::date - 1)::timestamp,
                         $3, now(), now())
                       ON CONFLICT (tenant_id, date)
                       DO UPDATE SET bytes = EXCLUDED.bytes,
                                     "updatedAt" = now()"#,
                )
                .bind(tenant)
                .bind(Uuid::new_v4().to_string())
                .bind(bytes)
                .execute(&mut *conn)
                .await
                .map_err(db_retry)?;
                Ok(bytes)
            })
        })
        .await
    }
}

impl StorageGauge for DbStorageGauge {
    fn record_yesterday<'a>(&'a self) -> BoxFuture<'a, Result<Value, ProcessError>> {
        Box::pin(async move {
            let tenants = self
                .sweep
                .tenants("worker-sweep-metering", Some("ACTIVE"))
                .await?;
            let (ok, _) = sweep_each(&tenants, "metering", |t| async move {
                self.gauge_tenant(t).await.map(|_| ())
            })
            .await?;
            Ok(json!({"ok": true, "tenants": ok}))
        })
    }
}

// ---------- backup / tenant-backup ----------

/// Orphan grace: BACKUP_ORPHAN_GRACE_MS env, default 30min.
fn orphan_grace_ms() -> i64 {
    std::env::var("BACKUP_ORPHAN_GRACE_MS")
        .ok()
        .and_then(|v| v.parse().ok())
        .unwrap_or(30 * 60 * 1000)
}

pub struct DbBackup {
    pub db: Arc<DbPool>,
    pub sweep: TenantSweep,
}

impl DbBackup {
    /// Lifecycle reconcile: BackupJob rows stuck in a running
    /// state past the orphan grace are marked failed with a
    /// named error (heartbeat stopped = pipeline died). Real
    /// DB leg; archive layout untouched.
    async fn reconcile(&self) -> Result<Value, ProcessError> {
        let tenants = self.sweep.tenants("worker-sweep-backup", None).await?;
        let grace = orphan_grace_ms();
        let mut recovered = 0u64;
        for tenant in &tenants {
            let tenant = *tenant;
            let n = tenant_tx(&self.db, tenant, |conn| {
                Box::pin(async move {
                    let r = sqlx::query(
                        r#"UPDATE "BackupJob"
                           SET status = 'failed',
                               "errorMessage" = 'orphaned: lifecycle heartbeat stopped',
                               "completedAt" = now(), "updatedAt" = now()
                           WHERE tenant_id = $1::uuid
                             AND status IN ('running', 'processing', 'in_progress', 'queued')
                             AND "updatedAt" < now() - ($2::bigint * interval '1 millisecond')"#,
                    )
                    .bind(tenant)
                    .bind(grace)
                    .execute(&mut *conn)
                    .await
                    .map_err(db_retry)?;
                    Ok::<u64, ProcessError>(r.rows_affected())
                })
            })
            .await?;
            recovered += n;
        }
        Ok(json!({"ok": true, "recovered": recovered, "tenants": tenants.len()}))
    }
}

impl BackupRunner for DbBackup {
    fn run<'a>(&'a self, action: &'a BackupAction) -> BoxFuture<'a, Result<Value, ProcessError>> {
        Box::pin(async move {
            match action {
                BackupAction::Reconcile => self.reconcile().await,
                BackupAction::Noop => Ok(json!({"ok": true, "noop": true})),
                other => Err(ProcessError::Unrecoverable(format!(
                    "backup_pipeline_not_ported: {other:?} archive layout not in evidence; \
                     refusing to fake a backup"
                ))),
            }
        })
    }
}

pub struct DbTenantBackup {
    pub db: Arc<DbPool>,
}

impl TenantBackupRunner for DbTenantBackup {
    fn run<'a>(&'a self, job: &'a TenantBackupJob) -> BoxFuture<'a, Result<Value, ProcessError>> {
        Box::pin(async move {
            let tenant = tenant_uuid(&job.tenant_id)?;
            // Real leg: verify the BackupJob row exists for this
            // tenant (cross-tenant/missing = Unrecoverable), then
            // fail named — snapshot archive semantics unported.
            let backup_id = job.backup_id.clone();
            let exists: Option<String> = tenant_tx(&self.db, tenant, |conn| {
                Box::pin(async move {
                    sqlx::query_scalar(
                        r#"SELECT id FROM "BackupJob"
                           WHERE tenant_id = $1::uuid AND id = $2 LIMIT 1"#,
                    )
                    .bind(tenant)
                    .bind(&backup_id)
                    .fetch_optional(&mut *conn)
                    .await
                    .map_err(db_retry)
                })
            })
            .await?;
            if exists.is_none() {
                return Err(ProcessError::Unrecoverable(format!(
                    "tenant_backup_not_found: {}",
                    job.backup_id
                )));
            }
            Err(ProcessError::Unrecoverable(format!(
                "tenant_backup_pipeline_not_ported: operation {} archive layout not in \
                 evidence; refusing to fake a tenant backup",
                job.operation
            )))
        })
    }
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]
mod tests {
    use super::*;

    #[test]
    fn orphan_grace_default() {
        // Env may be set in CI; only assert positivity.
        assert!(orphan_grace_ms() > 0);
    }
}
