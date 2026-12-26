//! Platform handler state + audit-mandatory tx runners.
//! Every platform DB access goes through `with_platform`: operator
//! id + purpose required, audit sink mandatory (None = fail closed,
//! Node parity). Internal-service routes use a system identity
//! (job `internal-service`), never a fake operator.

use std::future::Future;
use std::pin::Pin;
use std::sync::Arc;

use ecomate_db::{AuditPhase, DbPool, PlatformMeta, TxFuture, TxOptions, with_platform_audited};
use sqlx::PgConnection;

use crate::audit::record::{self as audit_record, AuditEvent};
use crate::error::ApiError;
use crate::operator::OperatorContext;

/// Audit sink: called Intent before, Completion after COMMIT/ROLLBACK.
pub type AuditSink = Arc<
    dyn Fn(AuditPhase) -> Pin<Box<dyn Future<Output = Result<(), String>> + Send>> + Send + Sync,
>;

/// Shared saas-api state.
#[derive(Clone)]
pub struct PlatformState {
    /// Platform DB pool (`ecomate_platform`).
    pub db: Arc<DbPool>,
    /// Mandatory audit sink; `None` fails every platform tx closed.
    pub audit: Option<AuditSink>,
    /// Internal service token (`x-platform-service-token`); empty =
    /// internal routes fail closed.
    pub internal_token: Arc<str>,
}

impl PlatformState {
    async fn run<T, F>(
        &self,
        operator_id: String,
        purpose: &str,
        read_only: bool,
        f: F,
    ) -> Result<T, ApiError>
    where
        F: for<'c> FnOnce(&'c mut PgConnection) -> TxFuture<'c, T, ApiError> + Send,
        T: Send,
    {
        self.run_audited(operator_id, purpose, read_only, None, f)
            .await
    }

    async fn run_audited<T, F>(
        &self,
        operator_id: String,
        purpose: &str,
        read_only: bool,
        event: Option<AuditEvent>,
        f: F,
    ) -> Result<T, ApiError>
    where
        F: for<'c> FnOnce(&'c mut PgConnection) -> TxFuture<'c, T, ApiError> + Send,
        T: Send,
    {
        let record_audit = should_record_audit(read_only, &operator_id, purpose);
        let purpose_owned = purpose.to_string();
        let actor_owned = operator_id.clone();
        let meta = PlatformMeta {
            operator_id,
            purpose: purpose.to_string(),
            read_only,
            opts: TxOptions::default(),
        };
        let sink = self.audit.clone().map(|sink| {
            move |phase: AuditPhase| {
                let sink = sink.clone();
                async move { sink(phase).await }
            }
        });
        // Same-tx AuditLog: the audit row inserts on the SAME
        // connection, after the mutation and before COMMIT
        // (`with_platform_audited` hook in ecomate-db). An audit
        // failure rolls the mutation back — a committed mutation
        // without its audit row is impossible. Reads,
        // system/internal writes and non-auditable purposes
        // (`.read`/`.guard`/`.prepare`/dry-run/heartbeat) pass
        // no hook: unchanged (system writes keep their explicit
        // in-tx audit rows).
        let event = event.unwrap_or_default();
        let audit_row = record_audit.then(|| audit_hook(actor_owned, purpose_owned, event));
        with_platform_audited(&self.db, meta, sink, f, audit_row).await
    }

    /// Operator read tx (READ ONLY).
    pub async fn read<T, F>(&self, op: &OperatorContext, purpose: &str, f: F) -> Result<T, ApiError>
    where
        F: for<'c> FnOnce(&'c mut PgConnection) -> TxFuture<'c, T, ApiError> + Send,
        T: Send,
    {
        self.run(op.id.clone(), purpose, true, f).await
    }

    /// Operator write tx.
    pub async fn write<T, F>(
        &self,
        op: &OperatorContext,
        purpose: &str,
        f: F,
    ) -> Result<T, ApiError>
    where
        F: for<'c> FnOnce(&'c mut PgConnection) -> TxFuture<'c, T, ApiError> + Send,
        T: Send,
    {
        self.run(op.id.clone(), purpose, false, f).await
    }

    /// Operator write tx with tenant/entity audit context, so
    /// tenant Activity (tenantId-filtered) records the mutation.
    pub async fn write_audited<T, F>(
        &self,
        op: &OperatorContext,
        purpose: &str,
        event: AuditEvent,
        f: F,
    ) -> Result<T, ApiError>
    where
        F: for<'c> FnOnce(&'c mut PgConnection) -> TxFuture<'c, T, ApiError> + Send,
        T: Send,
    {
        self.run_audited(op.id.clone(), purpose, false, Some(event), f)
            .await
    }

    /// Internal-service write tx (public capture, system identity).
    pub async fn system_write<T, F>(&self, purpose: &str, f: F) -> Result<T, ApiError>
    where
        F: for<'c> FnOnce(&'c mut PgConnection) -> TxFuture<'c, T, ApiError> + Send,
        T: Send,
    {
        self.run("internal-service".to_string(), purpose, false, f)
            .await
    }

    /// Internal-service read tx (system identity, no operator).
    pub async fn system_read<T, F>(&self, purpose: &str, f: F) -> Result<T, ApiError>
    where
        F: for<'c> FnOnce(&'c mut PgConnection) -> TxFuture<'c, T, ApiError> + Send,
        T: Send,
    {
        self.run("internal-service".to_string(), purpose, true, f)
            .await
    }
}

/// In-tx audit hook for `with_platform_audited`.
fn audit_hook(
    actor: String,
    purpose: String,
    event: AuditEvent,
) -> impl for<'c> FnOnce(&'c mut PgConnection) -> TxFuture<'c, (), ApiError> + Send {
    move |conn| Box::pin(async move { audit_record::record(conn, &actor, &purpose, &event).await })
}

/// Central AuditLog row decision: operator writes only.
/// Reads, the internal-service identity and non-auditable
/// purposes never get a central row.
pub fn should_record_audit(read_only: bool, operator_id: &str, purpose: &str) -> bool {
    !read_only && operator_id != "internal-service" && audit_record::is_auditable(purpose)
}

/// Timing-safe equality for the internal service token.
pub fn token_matches(provided: Option<&str>, expected: &str) -> bool {
    if expected.is_empty() {
        return false;
    }
    let provided = provided.unwrap_or("");
    let (a, b) = (provided.as_bytes(), expected.as_bytes());
    if a.len() != b.len() {
        return false;
    }
    let mut diff = 0u8;
    for i in 0..a.len() {
        diff |= a[i] ^ b[i];
    }
    diff == 0
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn audit_row_decision_matrix() {
        // Operator write: same-tx audit row.
        assert!(should_record_audit(false, "op-1", "tenants.status.update"));
        // Reads / system / guard purposes: unchanged, no row.
        assert!(!should_record_audit(true, "op-1", "tenants.status.update"));
        assert!(!should_record_audit(
            false,
            "internal-service",
            "tenants.status.update"
        ));
        assert!(!should_record_audit(false, "op-1", "auth.me.read"));
        assert!(!should_record_audit(
            false,
            "op-1",
            "tenants.impersonate.guard"
        ));
        assert!(!should_record_audit(
            false,
            "op-1",
            "billing.quote.accept.prepare"
        ));
    }

    #[test]
    fn token_fail_closed() {
        assert!(!token_matches(Some("x"), ""));
        assert!(!token_matches(None, "secret"));
        assert!(!token_matches(Some("secreu"), "secret"));
        assert!(token_matches(Some("secret"), "secret"));
    }
}
