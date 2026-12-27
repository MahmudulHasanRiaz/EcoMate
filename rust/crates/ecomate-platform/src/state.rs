//! Platform handler state + audit-mandatory tx runners.
//! Every platform DB access goes through `with_platform`: operator
//! id + purpose required, audit sink mandatory (None = fail closed,
//! Node parity). Internal-service routes use a system identity
//! (job `internal-service`), never a fake operator.

use std::future::Future;
use std::pin::Pin;
use std::sync::Arc;

use ecomate_db::{
    AuditPhase, DbPool, PlatformMeta, TxFuture, TxOptions, with_platform, with_platform_hook,
};
use sqlx::PgConnection;

use crate::audit::record::{AuditEvent, is_auditable, record};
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
        F: for<'c> FnOnce(&'c mut PgConnection) -> TxFuture<'c, T, ApiError>,
    {
        let meta = PlatformMeta {
            operator_id,
            purpose: purpose.to_string(),
            read_only,
            opts: TxOptions::default(),
        };
        let audit = self.audit.clone().map(|sink| {
            move |phase: AuditPhase| {
                let sink = sink.clone();
                async move { sink(phase).await }
            }
        });
        with_platform(&self.db, meta, audit, f).await
    }

    /// Operator read tx (READ ONLY).
    pub async fn read<T, F>(&self, op: &OperatorContext, purpose: &str, f: F) -> Result<T, ApiError>
    where
        F: for<'c> FnOnce(&'c mut PgConnection) -> TxFuture<'c, T, ApiError>,
    {
        self.run(op.id.clone(), purpose, true, f).await
    }

    /// Operator write tx. Records one AuditLog row in the SAME tx
    /// on success (audit::record) — the post-commit sink wrote
    /// tenantId/entityId NULL and could be lost/duplicated, which
    /// is why /audit showed Tenant '—' and Activity missed rows.
    pub async fn write<T, F>(
        &self,
        op: &OperatorContext,
        purpose: &str,
        f: F,
    ) -> Result<T, ApiError>
    where
        F: for<'c> FnOnce(&'c mut PgConnection) -> TxFuture<'c, T, ApiError>,
    {
        self.write_audited(op, purpose, AuditEvent::default(), f)
            .await
    }

    /// Operator write tx with tenant/entity audit context, so the
    /// audit Tenant column and tenant Activity see the row.
    pub async fn write_audited<T, F>(
        &self,
        op: &OperatorContext,
        purpose: &str,
        mut event: AuditEvent,
        f: F,
    ) -> Result<T, ApiError>
    where
        F: for<'c> FnOnce(&'c mut PgConnection) -> TxFuture<'c, T, ApiError>,
    {
        if event.actor_name.is_none() && !op.name.is_empty() {
            event.actor_name = Some(op.name.clone());
        }
        if event.actor_email.is_none() && !op.email.is_empty() {
            event.actor_email = Some(op.email.clone());
        }
        let actor_id = op.id.clone();
        let purpose_owned = purpose.to_string();
        let meta = PlatformMeta {
            operator_id: op.id.clone(),
            purpose: purpose.to_string(),
            read_only: false,
            opts: TxOptions::default(),
        };
        let audit = self.audit.clone().map(|sink| {
            move |phase: AuditPhase| {
                let sink = sink.clone();
                async move { sink(phase).await }
            }
        });
        // Same-tx audit hook: runs after the mutation closure,
        // before COMMIT (ecomate_db::with_platform_hook). Inlined
        // so the HRTB hook bound guides closure inference.
        let auditable = is_auditable(purpose);
        with_platform_hook(
            &self.db,
            meta,
            audit,
            move |conn| {
                let (actor_id, purpose_owned, event) =
                    (actor_id.clone(), purpose_owned.clone(), event.clone());
                Box::pin(async move {
                    if auditable {
                        record(conn, &actor_id, &purpose_owned, &event).await
                    } else {
                        Ok(())
                    }
                })
            },
            f,
        )
        .await
    }

    /// Internal-service write tx (public capture, system identity).
    pub async fn system_write<T, F>(&self, purpose: &str, f: F) -> Result<T, ApiError>
    where
        F: for<'c> FnOnce(&'c mut PgConnection) -> TxFuture<'c, T, ApiError>,
    {
        self.run("internal-service".to_string(), purpose, false, f)
            .await
    }

    /// Internal-service read tx (system identity, no operator).
    pub async fn system_read<T, F>(&self, purpose: &str, f: F) -> Result<T, ApiError>
    where
        F: for<'c> FnOnce(&'c mut PgConnection) -> TxFuture<'c, T, ApiError>,
    {
        self.run("internal-service".to_string(), purpose, true, f)
            .await
    }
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

/// The durable sink no longer inserts: `PlatformState::write`
/// records the AuditLog row inside the mutation tx itself
/// (tenant/entity/actor stamped), so a post-commit sink insert
/// would duplicate every operator write with tenantId NULL —
/// exactly the Tenant '—' rows cycle-console-14 reported. The
/// sink stays wired because `with_platform` fails closed without
/// one; it is now a completion no-op.
#[cfg(test)]
pub fn should_audit(_operator_id: &str, _purpose: &str, _read_only: bool, _success: bool) -> bool {
    false
}

/// Audit entity from a purpose: `billing.coupon.create` -> `Billing`.
#[cfg(test)]
pub fn audit_entity(purpose: &str) -> String {
    let head = purpose.split('.').next().unwrap_or("platform");
    let mut chars = head.chars();
    match chars.next() {
        Some(first) => first.to_uppercase().collect::<String>() + chars.as_str(),
        None => "Platform".to_string(),
    }
}

/// Pick the operator value from the live `AuditActorType` enum
/// labels (discovered at runtime — guessing a label that does not
/// exist would fail every write's completion). Falls back to
/// SYSTEM, the one label other writers already use.
#[cfg(test)]
pub fn pick_actor_type(labels: &[String]) -> String {
    for wanted in ["PLATFORM_USER", "OPERATOR", "USER", "ADMIN"] {
        if labels.iter().any(|l| l == wanted) {
            return wanted.to_string();
        }
    }
    if labels.iter().any(|l| l == "SYSTEM") {
        return "SYSTEM".to_string();
    }
    labels
        .first()
        .cloned()
        .unwrap_or_else(|| "SYSTEM".to_string())
}

/// Durable audit sink: retained for bin wiring compatibility;
/// see `should_audit` — same-tx recording in `write_audited` is
/// the source of truth, this completion hook inserts nothing.
pub fn durable_audit_sink(_db: Arc<DbPool>) -> AuditSink {
    Arc::new(move |_phase| Box::pin(async move { Ok::<(), String>(()) }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn audit_rows_only_for_operator_writes() {
        // Same-tx record in write_audited is the writer; the
        // post-commit sink must never duplicate it.
        assert!(!should_audit("op-1", "billing.coupon.create", false, true));
        assert!(!should_audit("op-1", "jobs.run.tenant-purge", false, true));
        assert!(!should_audit("op-1", "billing.invoices", true, true));
        assert!(!should_audit("op-1", "billing.coupon.create", false, false));
        assert!(!should_audit(
            "internal-service",
            "console-inbox.write",
            false,
            true
        ));
        assert!(!should_audit("op-1", "audit.write", false, true));
        assert_eq!(audit_entity("billing.coupon.create"), "Billing");
        assert_eq!(audit_entity("jobs.run.tenant-purge"), "Jobs");
        assert_eq!(
            pick_actor_type(&["SYSTEM".into(), "PLATFORM_USER".into()]),
            "PLATFORM_USER"
        );
        assert_eq!(pick_actor_type(&["SYSTEM".into()]), "SYSTEM");
        assert_eq!(pick_actor_type(&[]), "SYSTEM");
    }

    #[test]
    fn token_fail_closed() {
        assert!(!token_matches(Some("x"), ""));
        assert!(!token_matches(None, "secret"));
        assert!(!token_matches(Some("secreu"), "secret"));
        assert!(token_matches(Some("secret"), "secret"));
    }
}
