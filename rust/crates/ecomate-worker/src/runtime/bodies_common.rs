//! Wave28 shared body helpers: tenant parse, tenant tx wrapper,
//! platform tenant enumeration for sweep queues (marketing
//! sync-all, security-aggregate, metering, media recover).
//! Sweep enumeration needs the platform pool; absent pool is a
//! named Retryable, never a silent empty sweep.

use std::sync::Arc;

use ecomate_db::{DbPool, PlatformMeta, TxOptions, with_platform, with_tenant};
use uuid::Uuid;

use super::processors::ProcessError;

pub fn tenant_uuid(raw: &str) -> Result<Uuid, ProcessError> {
    raw.parse::<Uuid>()
        .map_err(|_| ProcessError::Unrecoverable("job payload missing tenantId".into()))
}

pub fn db_retry(e: impl std::fmt::Display) -> ProcessError {
    ProcessError::Retryable(format!("db_unavailable: {e}"))
}

/// Run `f` in a tenant tx; sqlx errors inside map via `db_retry`
/// at the call site (closure error type is ProcessError).
pub async fn tenant_tx<T, F>(db: &DbPool, tenant: Uuid, f: F) -> Result<T, ProcessError>
where
    F: for<'c> FnOnce(
        &'c mut sqlx::PgConnection,
    ) -> std::pin::Pin<
        Box<dyn std::future::Future<Output = Result<T, ProcessError>> + Send + 'c>,
    >,
{
    with_tenant(db, tenant, TxOptions::default(), f).await
}

/// Tenant list source for sweeps: platform `"Tenant"` rows.
/// `status_filter` None = all non-DELETED (registry rule);
/// Some("ACTIVE") = metering rule.
#[derive(Clone)]
pub struct TenantSweep {
    pub platform: Option<Arc<DbPool>>,
}

impl TenantSweep {
    pub async fn tenants(
        &self,
        purpose: &str,
        status_filter: Option<&str>,
    ) -> Result<Vec<Uuid>, ProcessError> {
        let Some(platform) = &self.platform else {
            return Err(ProcessError::Retryable(
                "platform_pool_not_wired: sweep tenant enumeration needs PLATFORM_DATABASE_URL"
                    .into(),
            ));
        };
        let filter = status_filter.map(str::to_string);
        let meta = PlatformMeta {
            operator_id: "internal-service".into(),
            purpose: purpose.to_string(),
            read_only: true,
            opts: TxOptions::default(),
        };
        let audit = |_phase| async { Ok::<(), String>(()) };
        let rows: Vec<(Uuid,)> = with_platform(platform, meta, Some(audit), |conn| {
            Box::pin(async move {
                sqlx::query_as(
                    r#"SELECT id FROM "Tenant"
                       WHERE status <> 'DELETED'
                         AND ($1::text IS NULL OR status = $1)
                       ORDER BY "createdAt" ASC, id ASC"#,
                )
                .bind(&filter)
                .fetch_all(&mut *conn)
                .await
                .map_err(db_retry)
            })
        })
        .await?;
        Ok(rows.into_iter().map(|r| r.0).collect())
    }
}

/// Per-tenant sweep runner: continue on per-tenant failure,
/// fail the job at the end if any tenant failed (retry re-runs
/// idempotent bodies). Returns (ok, failed) counts.
pub async fn sweep_each<F, Fut>(
    tenants: &[Uuid],
    queue: &str,
    mut run: F,
) -> Result<(usize, usize), ProcessError>
where
    F: FnMut(Uuid) -> Fut,
    Fut: std::future::Future<Output = Result<(), ProcessError>>,
{
    let mut ok = 0usize;
    let mut failed = 0usize;
    let mut last_err: Option<ProcessError> = None;
    for tenant in tenants {
        match run(*tenant).await {
            Ok(()) => ok += 1,
            Err(e) => {
                failed += 1;
                tracing::warn!(queue, tenant_id = %tenant, error = %e.message(),
                    "sweep tenant failed; continuing");
                last_err = Some(e);
            }
        }
    }
    if failed > 0 {
        return Err(ProcessError::Retryable(format!(
            "sweep_partial: {ok} ok, {failed} failed; last: {}",
            last_err
                .map(|e| e.message().to_string())
                .unwrap_or_default()
        )));
    }
    Ok((ok, failed))
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]
mod tests {
    use super::*;

    #[test]
    fn tenant_parse() {
        assert!(tenant_uuid("not-a-uuid").is_err());
        assert!(tenant_uuid(&Uuid::new_v4().to_string()).is_ok());
    }

    #[tokio::test]
    async fn sweep_without_platform_pool_is_named_retryable() {
        let sweep = TenantSweep { platform: None };
        let err = sweep.tenants("test", None).await.unwrap_err();
        assert!(err.message().contains("platform_pool_not_wired"));
    }
}
