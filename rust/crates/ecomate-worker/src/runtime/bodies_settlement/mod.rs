//! Wave28 courier-settlement-import body: api commit pipeline
//! ported (parse/xlsx/logic/import/commit/write helpers).
//! Stored file bytes via URL fetch or ObjectStorage get by key
//! (tenant storage config, same keys as media). Already-
//! imported conflict = success (replay-safe). Failure releases
//! the IMPORTING claim back to previousState.
#![allow(dead_code)] // ported engine: api twin uses full surface

mod courier_logic;
mod courier_parse;
mod courier_xlsx;
mod repo_courier;
mod repo_courier_commit;
mod repo_courier_import;
mod repo_courier_write;

use std::sync::Arc;
use std::time::Duration;

use ecomate_core::error::HttpError;
use ecomate_db::{AccessMode, DbError, DbPool, TxOptions, with_tenant};
use ecomate_integrations::seams::storage::{ObjectStorage, S3Config, local_root_from_env};
use serde_json::{Value, json};
use uuid::Uuid;

use super::bodies_common::{db_retry, tenant_tx, tenant_uuid};
use super::processors::{BoxFuture, ProcessError};
use super::processors_more::CourierSettlementImporter;
use crate::queues::CourierSettlementImportJob;

#[derive(Debug)]
pub struct ApiError(pub HttpError);
impl From<DbError> for ApiError {
    fn from(_: DbError) -> Self {
        Self(HttpError::internal())
    }
}
impl ApiError {
    pub fn bad(msg: impl Into<String>) -> Self {
        Self(HttpError::bad_request(msg))
    }
    pub fn not_ported(what: &str) -> Self {
        Self(HttpError::new(
            501,
            format!("{what} not yet ported to Rust (settlement remainder)"),
        ))
    }
    fn message(&self) -> String {
        self.0
            .message
            .as_str()
            .unwrap_or("settlement import failed")
            .to_string()
    }
    fn into_process(self) -> ProcessError {
        if self.0.status >= 500 {
            ProcessError::Retryable(self.message())
        } else {
            ProcessError::Unrecoverable(self.message())
        }
    }
}

pub fn db_err(e: sqlx::Error) -> ApiError {
    tracing::error!(error = %e, "settlement query failed");
    ApiError(HttpError::internal())
}

pub struct DbSettlementImporter {
    pub db: Arc<DbPool>,
    pub client: reqwest::Client,
}

impl DbSettlementImporter {
    async fn stored_bytes(
        &self,
        tenant: Uuid,
        storage_id: Option<&str>,
    ) -> Result<Vec<u8>, ProcessError> {
        let Some(id) = storage_id else {
            return Err(ProcessError::Unrecoverable(
                "The original file for this draft was not stored — re-upload it to continue."
                    .into(),
            ));
        };
        if id.starts_with("https://") || id.starts_with("http://") {
            let resp = self
                .client
                .get(id)
                .timeout(Duration::from_secs(30))
                .send()
                .await
                .map_err(|e| {
                    ProcessError::Retryable(format!("Unable to read the stored invoice file: {e}"))
                })?;
            if !resp.status().is_success() {
                return Err(ProcessError::Retryable(format!(
                    "Unable to read the stored invoice file: HTTP {}",
                    resp.status()
                )));
            }
            return resp
                .bytes()
                .await
                .map(|b| b.to_vec())
                .map_err(|e| ProcessError::Retryable(e.to_string()));
        }
        // Non-URL storage key: tenant ObjectStorage get.
        let rows: Vec<(String, String)> = tenant_tx(&self.db, tenant, |conn| {
            Box::pin(async move {
                sqlx::query_as(
                    r#"SELECT key, value FROM "SystemSetting"
                       WHERE tenant_id = $1::uuid AND key = ANY($2)"#,
                )
                .bind(tenant)
                .bind(
                    [
                        "storage_provider",
                        "storage_r2_endpoint",
                        "storage_r2_access_key",
                        "storage_r2_secret_key",
                        "storage_r2_bucket",
                    ]
                    .iter()
                    .map(|k| k.to_string())
                    .collect::<Vec<_>>(),
                )
                .fetch_all(&mut *conn)
                .await
                .map_err(db_retry)
            })
        })
        .await?;
        let map: std::collections::HashMap<String, String> = rows.into_iter().collect();
        let provider = map.get("storage_provider").map(String::as_str);
        let storage = if provider == Some("r2") || provider == Some("s3") {
            let get = |k: &str| map.get(k).cloned().unwrap_or_default();
            ObjectStorage::s3(S3Config {
                endpoint: get("storage_r2_endpoint"),
                bucket: get("storage_r2_bucket"),
                access_key: get("storage_r2_access_key"),
                secret_key: get("storage_r2_secret_key"),
            })
            .map_err(ProcessError::Retryable)?
        } else {
            ObjectStorage::local(local_root_from_env())
        };
        storage.get(id).await.map_err(|e| {
            ProcessError::Retryable(format!("Unable to read the stored invoice file: {e}"))
        })
    }

    async fn release_claim(&self, tenant: Uuid, invoice_id: &str, previous_state: Option<&str>) {
        let Some(prev) = previous_state.filter(|s| !s.is_empty()) else {
            return;
        };
        let (iid, prev) = (invoice_id.to_string(), prev.to_string());
        let _ = tenant_tx(&self.db, tenant, |conn| {
            Box::pin(async move {
                sqlx::query(
                    r#"UPDATE "CourierSettlementInvoice"
                       SET state = $3::"CourierSettlementInvoiceState",
                           "updatedAt" = now()
                       WHERE tenant_id = $1::uuid AND id = $2
                         AND state = 'IMPORTING'"#,
                )
                .bind(tenant)
                .bind(&iid)
                .bind(&prev)
                .execute(&mut *conn)
                .await
                .map_err(db_retry)?;
                Ok::<(), ProcessError>(())
            })
        })
        .await;
    }
}

impl CourierSettlementImporter for DbSettlementImporter {
    fn commit<'a>(
        &'a self,
        job: &'a CourierSettlementImportJob,
    ) -> BoxFuture<'a, Result<Value, ProcessError>> {
        Box::pin(async move {
            let tenant = tenant_uuid(&job.tenant_id)?;
            let invoice_id = job.invoice_id.clone();
            let loaded = with_tenant(
                &self.db,
                tenant,
                TxOptions {
                    access_mode: AccessMode::ReadOnly,
                    ..TxOptions::default()
                },
                |conn| {
                    let id = invoice_id.clone();
                    Box::pin(async move {
                        repo_courier_import::load_invoice_file(conn, tenant, &id).await
                    })
                },
            )
            .await
            .map_err(ApiError::into_process)?;
            let Some((header, storage, courier)) = loaded else {
                return Err(ProcessError::Unrecoverable("Invoice not found".into()));
            };
            if !repo_courier_import::DRAFT_STATES.contains(&header.state.as_str())
                && header.state != "IMPORTING"
            {
                // Replay of a committed import: success.
                return Ok(json!({"ok": true, "alreadyImported": true,
                                 "invoiceId": header.id, "state": header.state}));
            }
            let result = async {
                let bytes = self.stored_bytes(tenant, storage.as_deref()).await?;
                let filename = header
                    .file_name
                    .clone()
                    .unwrap_or_else(|| "invoice.csv".into());
                let mime = header.file_mime.clone();
                let actor = job.actor.clone();
                let id = invoice_id.clone();
                with_tenant(&self.db, tenant, TxOptions::default(), |conn| {
                    Box::pin(async move {
                        repo_courier_commit::commit(
                            conn,
                            tenant,
                            &id,
                            &bytes,
                            &filename,
                            mime.as_deref(),
                            Some(&courier),
                            actor.as_deref(),
                        )
                        .await
                    })
                })
                .await
                .map_err(ApiError::into_process)
            }
            .await;
            match result {
                Ok(v) => Ok(v),
                Err(e) if e.message().contains("already been imported") => {
                    Ok(json!({"ok": true, "alreadyImported": true,
                              "invoiceId": invoice_id}))
                }
                Err(e) => {
                    self.release_claim(tenant, &invoice_id, job.previous_state.as_deref())
                        .await;
                    Err(e)
                }
            }
        })
    }
}
