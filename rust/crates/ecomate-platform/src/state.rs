//! Platform handler state + audit-mandatory tx runners.
//! Every platform DB access goes through `with_platform`: operator
//! id + purpose required, audit sink mandatory (None = fail closed,
//! Node parity). Internal-service routes use a system identity
//! (job `internal-service`), never a fake operator.

use std::future::Future;
use std::pin::Pin;
use std::sync::Arc;

use ecomate_db::{AuditPhase, DbPool, PlatformMeta, TxFuture, TxOptions, with_platform};
use sqlx::PgConnection;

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

    /// Operator write tx.
    pub async fn write<T, F>(
        &self,
        op: &OperatorContext,
        purpose: &str,
        f: F,
    ) -> Result<T, ApiError>
    where
        F: for<'c> FnOnce(&'c mut PgConnection) -> TxFuture<'c, T, ApiError>,
    {
        self.run(op.id.clone(), purpose, false, f).await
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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn token_fail_closed() {
        assert!(!token_matches(Some("x"), ""));
        assert!(!token_matches(None, "secret"));
        assert!(!token_matches(Some("secreu"), "secret"));
        assert!(token_matches(Some("secret"), "secret"));
    }
}
