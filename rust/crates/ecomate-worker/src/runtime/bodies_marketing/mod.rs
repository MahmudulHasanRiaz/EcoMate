//! Wave28 marketing body: api wave-26 sync engine ported into
//! the worker (sync/entities/consume/status/allocation/
//! journal/money, ApiError shim over ecomate-core HttpError).
//! Meta leg real; Google/TikTok per-account skipped named
//! (api parity). Sweep enumerates platform tenants.
#![allow(dead_code)] // ported engine: api twin uses full surface

mod allocation;
mod consume;
mod entities;
mod journal;
mod money;
mod status;
mod sync;

use std::sync::Arc;

use ecomate_core::error::HttpError;
use ecomate_db::{AccessMode, DbError, DbPool, TxOptions};
use ecomate_integrations::seams::AppCipher;
use serde_json::Value;
use uuid::Uuid;

use super::bodies_common::{TenantSweep, sweep_each, tenant_uuid};
use super::processors::{BoxFuture, ProcessError};
use super::processors_more::MarketingSyncer;

/// ApiError shim (api marketing dto shape).
#[derive(Debug)]
pub struct ApiError(pub HttpError);
impl From<DbError> for ApiError {
    fn from(_: DbError) -> Self {
        Self(HttpError::internal())
    }
}
impl ApiError {
    pub fn not_implemented(m: impl Into<String>) -> Self {
        Self(HttpError::new(501, m))
    }
    pub fn bad(m: impl Into<String>) -> Self {
        Self(HttpError::bad_request(m))
    }
    fn into_process(self) -> ProcessError {
        let msg = self
            .0
            .message
            .as_str()
            .unwrap_or("marketing sync failed")
            .to_string();
        if self.0.status >= 500 {
            ProcessError::Retryable(msg)
        } else {
            ProcessError::Unrecoverable(msg)
        }
    }
}

/// Credential cipher seam (api stores::CredentialCipher shape).
pub trait CredentialCipher: Send + Sync {
    fn decrypt(&self, blob: &str) -> Result<Value, String>;
    fn encrypt(&self, value: &Value) -> Result<String, String>;
}

pub struct AppCipherAdapter(pub AppCipher);
impl CredentialCipher for AppCipherAdapter {
    fn decrypt(&self, blob: &str) -> Result<Value, String> {
        let plain = self.0.decrypt(blob)?;
        Ok(serde_json::from_str(&plain).unwrap_or(Value::String(plain)))
    }
    fn encrypt(&self, value: &Value) -> Result<String, String> {
        let plain = match value {
            Value::String(s) => s.clone(),
            other => other.to_string(),
        };
        self.0.encrypt(&plain)
    }
}

#[derive(Clone)]
pub struct MarketingState {
    pub db: Arc<DbPool>,
    pub cipher: Option<Arc<dyn CredentialCipher>>,
}

pub fn ro() -> TxOptions {
    TxOptions {
        access_mode: AccessMode::ReadOnly,
        ..TxOptions::default()
    }
}
pub fn rw() -> TxOptions {
    TxOptions::default()
}
pub fn uuid(s: &str) -> Result<Uuid, ApiError> {
    s.parse::<Uuid>()
        .map_err(|_| ApiError::bad("Validation failed (uuid is expected)"))
}

/// repo shim: db_err / one / audit (api marketing repo shapes).
pub mod repo {
    use serde_json::Value;
    use sqlx::PgConnection;
    use uuid::Uuid;

    use super::ApiError;
    use ecomate_core::error::HttpError;

    pub fn db_err(e: sqlx::Error) -> ApiError {
        tracing::error!(error = %e, "marketing query failed");
        ApiError(HttpError::internal())
    }

    pub async fn one(
        conn: &mut PgConnection,
        tenant_id: Uuid,
        table: &str,
        id: Uuid,
    ) -> Result<Option<Value>, ApiError> {
        let sql = format!(
            r#"SELECT row_to_json(t) AS j FROM "{table}" t
               WHERE t.tenant_id = $1::uuid AND t.id = $2"#
        );
        let row: Option<(Value,)> = sqlx::query_as(sqlx::AssertSqlSafe(sql.as_str()))
            .bind(tenant_id)
            .bind(id)
            .fetch_optional(conn)
            .await
            .map_err(db_err)?;
        Ok(row.map(|r| r.0))
    }

    pub async fn audit(
        conn: &mut PgConnection,
        tenant_id: Uuid,
        action: &str,
        entity_type: &str,
        entity_id: Uuid,
        metadata: Value,
    ) -> Result<(), ApiError> {
        sqlx::query(
            r#"INSERT INTO "MarketingAuditLog"
               (id, tenant_id, action, "entityType", "entityId", "actorId", metadata, "createdAt", "updatedAt")
               VALUES (gen_random_uuid(), $1::uuid, $2, $3, $4, NULL, $5, now(), now())"#,
        )
        .bind(tenant_id)
        .bind(action)
        .bind(entity_type)
        .bind(entity_id.to_string())
        .bind(metadata)
        .execute(conn)
        .await
        .map_err(db_err)?;
        Ok(())
    }
}

pub struct DbMarketingSyncer {
    pub state: MarketingState,
    pub sweep: TenantSweep,
}

impl MarketingSyncer for DbMarketingSyncer {
    fn sync_all_tenant<'a>(
        &'a self,
        tenant_id: &'a str,
        force_insights: bool,
    ) -> BoxFuture<'a, Result<Value, ProcessError>> {
        Box::pin(async move {
            let tenant = tenant_uuid(tenant_id)?;
            sync::sync_all_tenant(&self.state, tenant, force_insights, None)
                .await
                .map_err(ApiError::into_process)
        })
    }

    fn sync_all_sweep<'a>(
        &'a self,
        force_insights: bool,
    ) -> BoxFuture<'a, Result<Value, ProcessError>> {
        Box::pin(async move {
            let tenants = self.sweep.tenants("worker-sweep-marketing", None).await?;
            let mut results = Vec::new();
            let (ok, _) = sweep_each(&tenants, "marketing", |t| async move {
                sync::sync_all_tenant(&self.state, t, force_insights, None)
                    .await
                    .map(|_| ())
                    .map_err(ApiError::into_process)
            })
            .await?;
            results.push(serde_json::json!({"tenants": ok}));
            Ok(Value::Array(results))
        })
    }

    fn sync_account<'a>(
        &'a self,
        tenant_id: &'a str,
        ad_account_id: &'a str,
        force_insights: bool,
    ) -> BoxFuture<'a, Result<Value, ProcessError>> {
        Box::pin(async move {
            let tenant = tenant_uuid(tenant_id)?;
            let account = ad_account_id
                .parse::<Uuid>()
                .map_err(|_| ProcessError::Unrecoverable("invalid adAccountId".into()))?;
            sync::sync_all_tenant(&self.state, tenant, force_insights, Some(account))
                .await
                .map_err(ApiError::into_process)
        })
    }
}
