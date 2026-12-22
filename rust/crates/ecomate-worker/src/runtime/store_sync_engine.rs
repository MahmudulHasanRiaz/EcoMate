//! Wave 18: store sync engine bodies behind `StoreSyncer`
//! (Node sync.processors + sync-run.service, main 2026-12-22).
//! Product push sweep (assignments first, cap 500, empty-sweep
//! SKIPPED item + SUCCESS), single product, stock sweep/change,
//! sync-all fan-out child runs, run finish counts/status exact.
//! Provider IO behind `StoreProvider` seam — absent provider =
//! Retryable, run never fake-finished. Ingest/reconcile/import/
//! order-push bodies remain named Retryable gaps (never fake).
use super::processors::{BoxFuture, ProcessError};
use super::processors_store::{StoreSyncJob, StoreSyncer};
use ecomate_db::{DbPool, TxOptions, with_tenant};
use serde_json::{Value, json};
use std::sync::Arc;
use uuid::Uuid;

pub const EMPTY_SWEEP_REASON: &str = "EMPTY_SWEEP: 0 products assigned — nothing to push; product sync pushes EcoMate products out, it does not import";
pub const SWEEP_CAP: i64 = 500;

/// Provider IO seam (Shopify/Woo adapters). Credentials decrypted
/// by caller seam, passed as JSON, never logged.
pub trait StoreProvider: Send + Sync {
    fn push_product<'a>(
        &'a self,
        store: &'a Value,
        credentials: &'a Value,
        product: &'a Value,
    ) -> BoxFuture<'a, Result<PushOutcome, String>>;
    fn set_stock<'a>(
        &'a self,
        store: &'a Value,
        credentials: &'a Value,
        product: &'a Value,
    ) -> BoxFuture<'a, Result<(), String>>;
    fn delete_product<'a>(
        &'a self,
        _store: &'a Value,
        _credentials: &'a Value,
        _product_id: &'a str,
    ) -> BoxFuture<'a, Result<Value, String>> {
        Box::pin(async { Err("provider delete_product not wired".into()) })
    }
}

#[derive(Debug, Clone, PartialEq)]
pub enum PushOutcome {
    Pushed { external_id: Option<String> },
    Skipped { reason: String },
}

/// Credential decrypt seam (Node EncryptionService).
pub trait StoreCipher: Send + Sync {
    fn decrypt(&self, blob: &str) -> Result<Value, String>;
}

/// Child-job enqueue callback (tenant_id, run_id, store_id,
/// scope) — wave 25: tenant/scope included so the bin producer
/// can build the Node payload/jobId (sync vs stock-sync).
pub type EnqueueFn = Arc<
    dyn Fn(String, String, String, String) -> BoxFuture<'static, Result<(), String>> + Send + Sync,
>;

pub struct StoreSyncEngine {
    pub db: Arc<DbPool>,
    pub provider: Option<Arc<dyn StoreProvider>>,
    pub cipher: Option<Arc<dyn StoreCipher>>,
    /// Enqueue child store-sync job (sync-all fan-out).
    pub enqueue: Option<EnqueueFn>,
}

#[derive(Default, Clone, Copy)]
struct Counts {
    created: i64,
    updated: i64,
    skipped: i64,
    failed: i64,
}
impl Counts {
    fn to_json(self) -> Value {
        json!({"created": self.created, "updated": self.updated,
            "skipped": self.skipped, "failed": self.failed})
    }
}

#[derive(Debug)]
struct DbErr(String);
impl From<ecomate_db::DbError> for DbErr {
    fn from(e: ecomate_db::DbError) -> Self {
        Self(e.to_string())
    }
}
fn db_err(e: impl std::fmt::Display) -> DbErr {
    DbErr(e.to_string())
}

impl StoreSyncEngine {
    async fn tenant(&self, job: &StoreSyncJob) -> Result<Uuid, ProcessError> {
        job.tenant_id
            .as_deref()
            .and_then(|t| t.parse().ok())
            .ok_or_else(|| ProcessError::Unrecoverable("job payload missing tenantId".into()))
    }

    async fn finish(&self, t: Uuid, run_id: &str, c: Counts) -> Result<(), ProcessError> {
        // Node finish(): failed 0 SUCCESS, some success PARTIAL,
        // else FAILED; total = succeeded+failed+skipped.
        let succeeded = c.created + c.updated;
        let status = if c.failed == 0 {
            "SUCCESS"
        } else if succeeded > 0 {
            "PARTIAL"
        } else {
            "FAILED"
        };
        let run_id = run_id.to_string();
        with_tenant(&self.db, t, TxOptions::default(), |conn| {
            Box::pin(async move {
                sqlx::query(
                    r#"UPDATE "SyncRun" SET status = $3, "createdCount" = $4,
                         "updatedCount" = $5, "skippedCount" = $6,
                         "failedCount" = $7, "totalCount" = $8,
                         "finishedAt" = now()
                       WHERE tenant_id = $1::uuid AND id = $2"#,
                )
                .bind(t)
                .bind(&run_id)
                .bind(status)
                .bind(c.created)
                .bind(c.updated)
                .bind(c.skipped)
                .bind(c.failed)
                .bind(succeeded + c.failed + c.skipped)
                .execute(&mut *conn)
                .await
                .map_err(db_err)?;
                Ok::<_, DbErr>(())
            })
        })
        .await
        .map_err(|e: DbErr| ProcessError::Retryable(e.0))
    }

    async fn record_item(
        &self,
        t: Uuid,
        run_id: &str,
        store_id: Option<&str>,
        product_id: Option<&str>,
        status: &str,
        reason: Option<&str>,
    ) -> Result<(), ProcessError> {
        let (run_id, store_id, product_id, status, reason) = (
            run_id.to_string(),
            store_id.map(str::to_string),
            product_id.map(str::to_string),
            status.to_string(),
            reason.map(str::to_string),
        );
        with_tenant(&self.db, t, TxOptions::default(), |conn| {
            Box::pin(async move {
                sqlx::query(
                    r#"INSERT INTO "SyncRunItem" (tenant_id, id, "runId", "storeId",
                         "productId", "objectType", status, reason, "auditLevel",
                         "createdAt")
                       VALUES ($1::uuid, $2, $3, $4, $5, 'PRODUCT', $6, $7, 'G', now())"#,
                )
                .bind(t)
                .bind(Uuid::new_v4().to_string())
                .bind(&run_id)
                .bind(&store_id)
                .bind(&product_id)
                .bind(&status)
                .bind(&reason)
                .execute(&mut *conn)
                .await
                .map_err(db_err)?;
                Ok::<_, DbErr>(())
            })
        })
        .await
        .map_err(|e: DbErr| ProcessError::Retryable(e.0))
    }

    async fn store_and_creds(
        &self,
        t: Uuid,
        store_id: &str,
    ) -> Result<(Value, Value), ProcessError> {
        let sid = store_id.to_string();
        let row: Option<(Value, Option<String>)> =
            with_tenant(&self.db, t, TxOptions::default(), |conn| {
                Box::pin(async move {
                    let r = sqlx::query_as(
                        r#"SELECT row_to_json(s),
                                  (SELECT c."credentialsEnc" FROM "StoreCredential" c
                                   WHERE c.tenant_id = $1::uuid AND c."storeId" = s.id
                                   ORDER BY c."createdAt" DESC, c.id DESC LIMIT 1)
                           FROM "Store" s WHERE s.tenant_id = $1::uuid AND s.id = $2"#,
                    )
                    .bind(t)
                    .bind(&sid)
                    .fetch_optional(&mut *conn)
                    .await
                    .map_err(db_err)?;
                    Ok::<_, DbErr>(r)
                })
            })
            .await
            .map_err(|e: DbErr| ProcessError::Retryable(e.0))?;
        let (store, enc) =
            row.ok_or_else(|| ProcessError::Unrecoverable(format!("store not found: {store_id}")))?;
        let creds = match enc.as_deref().filter(|e| !e.is_empty()) {
            Some(blob) => self
                .cipher
                .as_ref()
                .ok_or_else(|| {
                    ProcessError::Retryable("store_cipher_not_wired: seam absent".into())
                })?
                .decrypt(blob)
                .map_err(ProcessError::Retryable)?,
            None => json!({}),
        };
        Ok((store, creds))
    }

    async fn assigned_products(
        &self,
        t: Uuid,
        store_id: &str,
        product_id: Option<&str>,
    ) -> Result<Vec<Value>, ProcessError> {
        let (sid, pid) = (store_id.to_string(), product_id.map(str::to_string));
        with_tenant(&self.db, t, TxOptions::default(), |conn| {
            Box::pin(async move {
                let rows: Vec<(Value,)> = sqlx::query_as(
                    r#"SELECT row_to_json(p) || jsonb_build_object(
                              'externalId', m."externalId")
                       FROM "Product" p
                       JOIN "ProductStoreAssignment" a
                         ON a.tenant_id = $1::uuid AND a."storeId" = $2
                        AND a."productId" = p.id
                       LEFT JOIN "StoreProductMapping" m
                         ON m.tenant_id = $1::uuid AND m."storeId" = $2
                        AND m."productId" = p.id
                       WHERE p.tenant_id = $1::uuid
                         AND ($3::text IS NULL OR p.id = $3)
                       ORDER BY a."createdAt" ASC, p.id ASC LIMIT $4"#,
                )
                .bind(t)
                .bind(&sid)
                .bind(&pid)
                .bind(SWEEP_CAP)
                .fetch_all(&mut *conn)
                .await
                .map_err(db_err)?;
                Ok::<_, DbErr>(rows.into_iter().map(|r| r.0).collect())
            })
        })
        .await
        .map_err(|e: DbErr| ProcessError::Retryable(e.0))
    }

    fn provider(&self) -> Result<&Arc<dyn StoreProvider>, ProcessError> {
        self.provider
            .as_ref()
            .ok_or_else(|| ProcessError::Retryable("store_provider_not_wired: seam absent".into()))
    }

    async fn product_push(&self, job: &StoreSyncJob) -> Result<Value, ProcessError> {
        let t = self.tenant(job).await?;
        let store_id = job
            .store_id
            .clone()
            .ok_or_else(|| ProcessError::Unrecoverable("missing storeId".into()))?;
        let run_id = job.run_id.clone().unwrap_or_default();
        if job.name == "product-delete" {
            let pid = job.product_id.clone().unwrap_or_default();
            let (store, creds) = self.store_and_creds(t, &store_id).await?;
            return self
                .provider()?
                .delete_product(&store, &creds, &pid)
                .await
                .map_err(ProcessError::Unrecoverable);
        }
        let products = self
            .assigned_products(t, &store_id, job.product_id.as_deref())
            .await?;
        let mut counts = Counts::default();
        if products.is_empty() && job.product_id.is_none() {
            if !run_id.is_empty() {
                self.record_item(
                    t,
                    &run_id,
                    Some(&store_id),
                    None,
                    "SKIPPED",
                    Some(EMPTY_SWEEP_REASON),
                )
                .await?;
            }
            counts.skipped += 1;
            if !run_id.is_empty() {
                self.finish(t, &run_id, counts).await?;
            }
            return Ok(counts.to_json());
        }
        // Provider check BEFORE any item/finish writes: unwired
        // seam must not fake a completed run.
        let provider = self.provider()?.clone();
        let (store, creds) = self.store_and_creds(t, &store_id).await?;
        for product in &products {
            let pid = product["id"].as_str().map(str::to_string);
            let had_external = product["externalId"]
                .as_str()
                .is_some_and(|s| !s.trim().is_empty());
            match provider.push_product(&store, &creds, product).await {
                Ok(PushOutcome::Pushed { external_id }) => {
                    if had_external {
                        counts.updated += 1;
                    } else {
                        counts.created += 1;
                    }
                    if let (Some(ext), Some(pid2)) = (external_id, pid.clone())
                        && !ext.is_empty()
                    {
                        let (sid2, ext2) = (store_id.clone(), ext.clone());
                        let _ = with_tenant(&self.db, t, TxOptions::default(), |conn| {
                            Box::pin(async move {
                                sqlx::query(
                                    r#"INSERT INTO "StoreProductMapping"
                                         (tenant_id, id, "storeId", "productId",
                                          "externalId", "createdAt", "updatedAt")
                                       VALUES ($1::uuid, $2, $3, $4, $5, now(), now())
                                       ON CONFLICT (tenant_id, "storeId", "productId")
                                       DO UPDATE SET "externalId" = EXCLUDED."externalId",
                                                     "updatedAt" = now()"#,
                                )
                                .bind(t)
                                .bind(Uuid::new_v4().to_string())
                                .bind(&sid2)
                                .bind(&pid2)
                                .bind(&ext2)
                                .execute(&mut *conn)
                                .await
                                .map_err(db_err)?;
                                Ok::<_, DbErr>(())
                            })
                        })
                        .await;
                    }
                }
                Ok(PushOutcome::Skipped { reason }) => {
                    counts.skipped += 1;
                    if !run_id.is_empty() {
                        self.record_item(
                            t,
                            &run_id,
                            Some(&store_id),
                            pid.as_deref(),
                            "SKIPPED",
                            Some(&reason),
                        )
                        .await?;
                    }
                }
                Err(e) => {
                    counts.failed += 1;
                    if !run_id.is_empty() {
                        self.record_item(
                            t,
                            &run_id,
                            Some(&store_id),
                            pid.as_deref(),
                            "FAILED",
                            Some(&e),
                        )
                        .await?;
                    }
                }
            }
        }
        if !run_id.is_empty() {
            self.finish(t, &run_id, counts).await?;
        }
        Ok(counts.to_json())
    }

    async fn stock_sweep(&self, job: &StoreSyncJob) -> Result<Value, ProcessError> {
        let t = self.tenant(job).await?;
        let store_id = job
            .store_id
            .clone()
            .ok_or_else(|| ProcessError::Unrecoverable("missing storeId".into()))?;
        let run_id = job.run_id.clone().unwrap_or_default();
        let products = self
            .assigned_products(t, &store_id, job.product_id.as_deref())
            .await?;
        let mut counts = Counts::default();
        if products.is_empty() {
            counts.skipped += 1;
            if !run_id.is_empty() {
                self.record_item(
                    t,
                    &run_id,
                    Some(&store_id),
                    None,
                    "SKIPPED",
                    Some(EMPTY_SWEEP_REASON),
                )
                .await?;
                self.finish(t, &run_id, counts).await?;
            }
            return Ok(counts.to_json());
        }
        let provider = self.provider()?.clone();
        let (store, creds) = self.store_and_creds(t, &store_id).await?;
        for product in &products {
            match provider.set_stock(&store, &creds, product).await {
                Ok(()) => counts.updated += 1,
                Err(e) => {
                    counts.failed += 1;
                    if !run_id.is_empty() {
                        self.record_item(
                            t,
                            &run_id,
                            Some(&store_id),
                            product["id"].as_str(),
                            "FAILED",
                            Some(&e),
                        )
                        .await?;
                    }
                }
            }
        }
        if !run_id.is_empty() {
            self.finish(t, &run_id, counts).await?;
        }
        Ok(counts.to_json())
    }

    async fn sync_all(&self, job: &StoreSyncJob) -> Result<Value, ProcessError> {
        let t = self.tenant(job).await?;
        let batch_run_id = job.batch_run_id.clone().unwrap_or_default();
        let scope = job.scope.clone().unwrap_or_else(|| "PRODUCT".into());
        let stores: Vec<(String, String)> =
            with_tenant(&self.db, t, TxOptions::default(), |conn| {
                Box::pin(async move {
                    let r = sqlx::query_as(
                        r#"SELECT id, kind FROM "Store" WHERE tenant_id = $1::uuid
                           ORDER BY "createdAt" ASC, id ASC"#,
                    )
                    .bind(t)
                    .fetch_all(&mut *conn)
                    .await
                    .map_err(db_err)?;
                    Ok::<_, DbErr>(r)
                })
            })
            .await
            .map_err(|e: DbErr| ProcessError::Retryable(e.0))?;
        let external: Vec<&(String, String)> = stores.iter().filter(|s| s.1 != "NATIVE").collect();
        let excluded = (stores.len() - external.len()) as i64;
        let enqueue = self.enqueue.as_ref().ok_or_else(|| {
            ProcessError::Retryable("store_enqueue_not_wired: seam absent".into())
        })?;
        let mut child_ids = Vec::new();
        for (store_id, _) in &external {
            let child_id = Uuid::new_v4().to_string();
            let (cid, sid, scope2) = (child_id.clone(), store_id.clone(), scope.clone());
            with_tenant(&self.db, t, TxOptions::default(), |conn| {
                Box::pin(async move {
                    sqlx::query(
                        r#"INSERT INTO "SyncRun" (tenant_id, id, scope, status,
                             "triggerType", "storeId", "correlationId",
                             "startedAt", "createdAt")
                           VALUES ($1::uuid, $2, $3, 'RUNNING', 'MANUAL', $4,
                             $5, now(), now())"#,
                    )
                    .bind(t)
                    .bind(&cid)
                    .bind(&scope2)
                    .bind(&sid)
                    .bind(Uuid::new_v4().to_string())
                    .execute(&mut *conn)
                    .await
                    .map_err(db_err)?;
                    Ok::<_, DbErr>(())
                })
            })
            .await
            .map_err(|e: DbErr| ProcessError::Retryable(e.0))?;
            enqueue(
                t.to_string(),
                child_id.clone(),
                store_id.clone(),
                scope.clone(),
            )
            .await
            .map_err(ProcessError::Retryable)?;
            child_ids.push(child_id);
        }
        if !batch_run_id.is_empty() {
            self.finish(
                t,
                &batch_run_id,
                Counts {
                    created: child_ids.len() as i64,
                    skipped: excluded,
                    ..Default::default()
                },
            )
            .await?;
        }
        Ok(json!({"batchRunId": batch_run_id, "childRunIds": child_ids,
            "excludedNativeCount": excluded}))
    }
}

impl StoreSyncer for StoreSyncEngine {
    fn run<'a>(&'a self, job: &'a StoreSyncJob) -> BoxFuture<'a, Result<Value, ProcessError>> {
        Box::pin(async move {
            match (job.queue, job.name.as_str()) {
                ("store-product-sync", "sync-all") => self.sync_all(job).await,
                ("store-product-sync", _) => self.product_push(job).await,
                ("store-stock-sync", "stock-store-sweep" | "stock-change") => {
                    self.stock_sweep(job).await
                }
                (queue, name) => Err(ProcessError::Retryable(format!(
                    "store_sync_body_not_ported: {queue}/{name} stays on Node worker"
                ))),
            }
        })
    }
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]
mod tests {
    use super::*;
    #[test]
    fn counts_shape() {
        let c = Counts {
            created: 1,
            updated: 2,
            skipped: 3,
            failed: 0,
        };
        assert_eq!(c.to_json()["skipped"], json!(3));
        assert!(EMPTY_SWEEP_REASON.starts_with("EMPTY_SWEEP:"));
    }
}
