//! Thin stores handlers: extract -> tenant tx -> repo -> shape.
//! Provider/OAuth/sync-engine legs behind seams, honest 501 when
//! unwired (named in STORES-COURIER-COVERAGE.md).

use std::collections::HashMap;
use std::sync::Arc;

use axum::Json;
use axum::extract::{Extension, Path, State};
use axum::http::StatusCode;
use ecomate_core::error::HttpError;
use ecomate_db::{AccessMode, DbPool, TxOptions, with_tenant};
use ecomate_domain::stores::{
    STORE_KINDS, StoresError, identity_fingerprint, normalise_domain, stores_enabled,
};
use serde_json::{Value, json};
use uuid::Uuid;

use super::dto::{
    ApiError, CreateImportSkipDto, CreateStoreDto, HandlerResult, ListQuery, RotateCredentialsDto,
    UpdateStoreDto,
};
use super::repo;
use crate::tenant_middleware::TenantContext;

/// Credential encryption seam (Node EncryptionService AES-256-GCM).
/// None = credential writes honest 501, never plaintext at rest.
pub trait CredentialCipher: Send + Sync {
    /// Encrypt credential JSON -> credentialsEnc blob.
    fn encrypt(&self, credentials: &Value) -> Result<String, String>;
    /// Decrypt credentialsEnc blob -> credential JSON (wave 14).
    /// Default: not wired — callers honest-501, never plaintext.
    fn decrypt(&self, _blob: &str) -> Result<Value, String> {
        Err("credential decrypt seam not wired".into())
    }
    /// Decrypt a single-field blob (Node per-field *Enc columns,
    /// e.g. Steadfast webhookSecretEnc) -> plaintext.
    /// Default: not wired — callers honest-501, never plaintext.
    fn decrypt_text(&self, _blob: &str) -> Result<String, String> {
        Err("credential decrypt seam not wired".into())
    }
    /// Encrypt a single field (Node EncryptionService.encrypt(text)
    /// per-field *Enc columns, e.g. Steadfast apiKeyEnc).
    /// Default: not wired — callers honest-501, never plaintext.
    fn encrypt_text(&self, _plain: &str) -> Result<String, String> {
        Err("credential encrypt seam not wired".into())
    }
}

/// Sync enqueue seam (BullMQ producer in bin/worker lane).
#[async_trait::async_trait]
pub trait SyncEnqueuer: Send + Sync {
    /// Enqueue sync job; returns job id.
    async fn enqueue(&self, tenant: Uuid, store_id: &str, kind: &str) -> Result<String, String>;
    /// Product-import page enqueue capability (Node queues.enqueue
    /// 'store-product-import'/'import-page', jobId
    /// `import-page-{batchRunId}-{pageIndex}`). Default unwired:
    /// import routes honest-501 before creating a batch run.
    fn supports_import_enqueue(&self) -> bool {
        false
    }
    /// Enqueue one job per 100-decision page (payload
    /// {batchRunId, storeId, pageIndex, decisions} + tenantId).
    async fn enqueue_import_pages(
        &self,
        _tenant: Uuid,
        _store_id: &str,
        _batch_run_id: &str,
        _pages: &[Value],
    ) -> Result<(), String> {
        Err("store product import enqueue seam not wired".into())
    }
    /// Generic BullMQ job enqueue capability (wave 23: publish /
    /// reconcile / retention / attempt-retry / webhook ingest +
    /// replay). Default unwired: callers honest-501 BEFORE creating
    /// any run row (no orphan RUNNING run, no claimed delivery).
    fn supports_job_enqueue(&self) -> bool {
        false
    }
    /// Enqueue one named job with Node payload + jobId; returns job id.
    async fn enqueue_job(
        &self,
        _tenant: Uuid,
        _queue: &str,
        _job: &str,
        _payload: Value,
        _job_id: &str,
    ) -> Result<String, String> {
        Err("store sync job enqueue seam not wired".into())
    }
}

/// Stores handler state.
#[derive(Clone)]
pub struct StoresState {
    /// Tenant DB pool.
    pub db: Arc<DbPool>,
    /// Credential cipher seam; None until encryption lane wires it.
    pub cipher: Option<Arc<dyn CredentialCipher>>,
    /// Provider HTTP client seam (wave 14).
    pub provider: Option<Arc<ecomate_integrations::outbound::provider::ProviderHttp>>,
    /// Sync enqueue seam; None = honest 501.
    pub sync_enqueue: Option<Arc<dyn SyncEnqueuer>>,
}

pub(super) fn tenant(ctx: &Option<Extension<TenantContext>>) -> Result<Uuid, ApiError> {
    ctx.as_ref()
        .and_then(|Extension(c)| c.tenant_id.parse::<Uuid>().ok())
        .ok_or_else(|| ApiError(HttpError::forbidden("Tenant context required")))
}
pub(super) fn ro() -> TxOptions {
    TxOptions {
        access_mode: AccessMode::ReadOnly,
        ..TxOptions::default()
    }
}
pub(super) fn rw() -> TxOptions {
    TxOptions::default()
}
pub(super) fn uuid(s: &str) -> Result<Uuid, ApiError> {
    s.parse::<Uuid>()
        .map_err(|_| ApiError::bad("Validation failed (uuid is expected)"))
}
/// Node assertEnabled: runtime kill-switch flags (BR-25).
pub(super) fn assert_enabled() -> Result<(), ApiError> {
    let env: HashMap<String, String> = std::env::vars().collect();
    if stores_enabled(&env) {
        Ok(())
    } else {
        Err(ApiError::forbidden("Third-party stores are disabled"))
    }
}
pub(super) fn page_of(q: &ListQuery) -> (i64, i64) {
    let per = q
        .per_page
        .as_deref()
        .and_then(|s| s.parse::<f64>().ok())
        .map(|n| (n.floor() as i64).clamp(1, 50))
        .unwrap_or(10);
    let page = q
        .page
        .as_deref()
        .and_then(|s| s.parse::<f64>().ok())
        .map(|n| (n.floor() as i64).max(1))
        .unwrap_or(1);
    (page, per)
}
pub(super) fn paged_meta(data: Vec<Value>, total: i64, page: i64, per: i64) -> Json<Value> {
    let total_pages = ((total + per - 1) / per).max(1);
    Json(json!({"data": data, "meta": {"page": page, "perPage": per,
        "total": total, "totalPages": total_pages}}))
}

/// Honest 501 for provider/OAuth/sync-engine legs.
pub(super) async fn not_yet() -> (StatusCode, Json<Value>) {
    (
        StatusCode::NOT_IMPLEMENTED,
        Json(json!({"message": "not yet ported (wave 8 stores: provider/oauth/sync leg)"})),
    )
}

/// GET /api/stores — list + _count (Node list; lazy NATIVE ensure
/// and provider probes are named gaps, reads never fake status).
pub async fn list(
    State(s): State<StoresState>,
    ctx: Option<Extension<TenantContext>>,
) -> HandlerResult {
    assert_enabled()?;
    let t = tenant(&ctx)?;
    let rows = with_tenant(&s.db, t, ro(), |conn| {
        Box::pin(async move {
            let sql = r#"SELECT row_to_json(s) AS j,
              (SELECT count(*) FROM "StoreCredential" c
                WHERE c.tenant_id=$1::uuid AND c."storeId"=s.id) AS cred,
              (SELECT count(*) FROM "StoreHealthCheck" h
                WHERE h.tenant_id=$1::uuid AND h."storeId"=s.id) AS health
              FROM "Store" s WHERE s.tenant_id=$1::uuid
              ORDER BY s."createdAt" DESC, s.id DESC"#;
            let rows: Vec<(Value, i64, i64)> = sqlx::query_as(sql)
                .bind(t)
                .fetch_all(&mut *conn)
                .await
                .map_err(repo::db_err)?;
            Ok::<_, ApiError>(
                rows.into_iter()
                    .map(|(j, c, h)| repo::with_counts(repo::sanitize(j), c, h))
                    .collect::<Vec<_>>(),
            )
        })
    })
    .await?;
    Ok(Json(Value::Array(rows)))
}

/// POST /api/stores — validation + duplicate fingerprint 409 +
/// insert; credentials need cipher seam (platform binding claim,
/// per-provider limit, provisioning = named gaps).
pub async fn create(
    State(s): State<StoresState>,
    ctx: Option<Extension<TenantContext>>,
    Json(dto): Json<CreateStoreDto>,
) -> HandlerResult {
    assert_enabled()?;
    if !STORE_KINDS.contains(&dto.kind.as_str()) {
        return Err(ApiError::bad(StoresError::InvalidKind.to_string()));
    }
    // Per-kind micro gate (admin_custom_stores and siblings were
    // only route-gated on OAuth authorize, not on create).
    let kind_feature = match dto.kind.as_str() {
        "CUSTOM" => Some("admin_custom_stores"),
        "WOOCOMMERCE" => Some("admin_woocommerce_stores"),
        "SHOPIFY" => Some("admin_shopify_stores"),
        _ => None,
    };
    if let Some(f) = kind_feature {
        let held: std::collections::HashSet<String> = ctx
            .as_ref()
            .and_then(|Extension(c)| c.record.features.clone())
            .unwrap_or_default()
            .into_iter()
            .collect();
        if !crate::guard::can_use(&held, f) {
            return Err(ApiError::forbidden(format!(
                "Feature \"{f}\" is not included in your plan"
            )));
        }
    }
    if dto.name.trim().is_empty() || dto.name.chars().count() > 255 {
        return Err(ApiError::bad(
            "name must be shorter than or equal to 255 characters",
        ));
    }
    let t = tenant(&ctx)?;
    let fingerprint = identity_fingerprint(
        &dto.kind,
        dto.provider_store_id.as_deref(),
        dto.domain.as_deref(),
    );
    let domain = normalise_domain(dto.domain.as_deref());
    let enc = match (&dto.credentials, &s.cipher) {
        (Some(c), Some(cipher)) => Some(
            cipher
                .encrypt(c)
                .map_err(|_| ApiError(HttpError::internal()))?,
        ),
        (Some(_), None) => return Ok(not_yet().await.1),
        _ => None,
    };
    let row = with_tenant(&s.db, t, rw(), |conn| {
        Box::pin(async move {
            let dup: Option<(Uuid,)> = sqlx::query_as(
                r#"SELECT id FROM "Store" WHERE tenant_id=$1::uuid
                   AND "identityFingerprint"=$2 LIMIT 1"#,
            )
            .bind(t)
            .bind(&fingerprint)
            .fetch_optional(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            if dup.is_some() {
                return Err(ApiError::conflict(
                    "This store is already connected — reconnect it instead",
                ));
            }
            let id = Uuid::new_v4();
            let inserted: (Value,) = sqlx::query_as(
                r#"INSERT INTO "Store" (id, tenant_id, kind, name,
                     "domainNormalised", "identityFingerprint",
                     "providerStoreId", status, "healthState",
                     "autoSyncEnabled", settings, "createdAt", "updatedAt")
                   VALUES ($1,$2::uuid,$3::text,$4,$5,$6,$7,'PENDING','UNKNOWN',
                     true,'{}'::jsonb,now(),now())
                   RETURNING row_to_json("Store")"#,
            )
            .bind(id)
            .bind(t)
            .bind(&dto.kind)
            .bind(&dto.name)
            .bind(&domain)
            .bind(&fingerprint)
            .bind(&dto.provider_store_id)
            .fetch_one(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            if let Some(enc) = enc {
                sqlx::query(
                    r#"INSERT INTO "StoreCredential" (id, tenant_id, "storeId",
                         "credentialsEnc", "createdAt", "updatedAt")
                       VALUES (gen_random_uuid(),$1::uuid,$2,$3,now(),now())"#,
                )
                .bind(t)
                .bind(id)
                .bind(enc)
                .execute(&mut *conn)
                .await
                .map_err(repo::db_err)?;
            }
            Ok::<_, ApiError>(repo::sanitize(inserted.0))
        })
    })
    .await?;
    Ok(Json(row))
}

/// GET /api/stores/{id}
pub async fn detail(
    State(s): State<StoresState>,
    ctx: Option<Extension<TenantContext>>,
    Path(id): Path<String>,
) -> HandlerResult {
    assert_enabled()?;
    let t = tenant(&ctx)?;
    let id = uuid(&id)?;
    let row = with_tenant(&s.db, t, ro(), |conn| {
        Box::pin(async move {
            let store = repo::require_store(conn, t, id).await?;
            let counts: (i64, i64) = sqlx::query_as(
                r#"SELECT (SELECT count(*) FROM "StoreCredential"
                     WHERE tenant_id=$1::uuid AND "storeId"=$2),
                   (SELECT count(*) FROM "StoreHealthCheck"
                     WHERE tenant_id=$1::uuid AND "storeId"=$2)"#,
            )
            .bind(t)
            .bind(id)
            .fetch_one(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            Ok::<_, ApiError>(repo::with_counts(store, counts.0, counts.1))
        })
    })
    .await?;
    Ok(Json(row))
}

/// PATCH /api/stores/{id} — settings merge (syncScope/syncDirection
/// filtered, initialSyncPolicy BR-05), NATIVE autoSync guard.
pub async fn update(
    State(s): State<StoresState>,
    ctx: Option<Extension<TenantContext>>,
    Path(id): Path<String>,
    Json(dto): Json<UpdateStoreDto>,
) -> HandlerResult {
    assert_enabled()?;
    if let Some(policy) = &dto.initial_sync_policy
        && policy != "adopt_existing"
    {
        return Err(ApiError::bad(
            StoresError::InvalidInitialSyncPolicy.to_string(),
        ));
    }
    let t = tenant(&ctx)?;
    let id = uuid(&id)?;
    let row = with_tenant(&s.db, t, rw(), |conn| {
        Box::pin(async move {
            let store = repo::require_store(conn, t, id).await?;
            if store.get("kind").and_then(Value::as_str) == Some("NATIVE")
                && dto.auto_sync_enabled.is_some()
            {
                return Err(ApiError::bad("NATIVE store has no sync settings (BR-20)"));
            }
            let mut settings = store
                .get("settings")
                .cloned()
                .filter(Value::is_object)
                .unwrap_or_else(|| json!({}));
            if let Some(extra) = &dto.settings
                && let (Some(dst), Some(src)) = (settings.as_object_mut(), extra.as_object())
            {
                for (k, v) in src {
                    dst.insert(k.clone(), v.clone());
                }
            }
            for (key, val) in [
                ("syncScope", &dto.sync_scope),
                ("syncDirection", &dto.sync_direction),
            ] {
                if let Some(v) = val {
                    let mut merged = settings
                        .get(key)
                        .cloned()
                        .filter(Value::is_object)
                        .unwrap_or_else(|| json!({}));
                    if let (Some(dst), Some(src)) = (merged.as_object_mut(), v.as_object()) {
                        for (k, x) in src {
                            if key == "syncDirection"
                                && !matches!(x.as_str(), Some("both" | "pull" | "push"))
                            {
                                continue;
                            }
                            dst.insert(k.clone(), x.clone());
                        }
                    }
                    if let Some(o) = settings.as_object_mut() {
                        o.insert(key.into(), merged);
                    }
                }
            }
            if (dto.sync_scope.is_some() || dto.initial_sync_policy.is_some())
                && let Some(o) = settings.as_object_mut()
            {
                o.insert(
                    "initialSyncPolicy".into(),
                    json!(
                        dto.initial_sync_policy
                            .clone()
                            .unwrap_or_else(|| "adopt_existing".into())
                    ),
                );
            }
            let updated: (Value,) = sqlx::query_as(
                r#"UPDATE "Store" SET
                     name = COALESCE($3, name),
                     "autoSyncEnabled" = COALESCE($4, "autoSyncEnabled"),
                     "logoUrl" = CASE WHEN $5 IS NULL THEN "logoUrl"
                       WHEN $5 = '' THEN NULL ELSE $5 END,
                     settings = $6, "updatedAt" = now()
                   WHERE tenant_id=$1::uuid AND id=$2
                   RETURNING row_to_json("Store")"#,
            )
            .bind(t)
            .bind(id)
            .bind(&dto.name)
            .bind(dto.auto_sync_enabled)
            .bind(&dto.logo_url)
            .bind(&settings)
            .fetch_one(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            Ok::<_, ApiError>(repo::sanitize(updated.0))
        })
    })
    .await?;
    Ok(Json(row))
}

/// DELETE /api/stores/{id} — disconnect retains identity/history;
/// health row recorded (platform binding flip = named gap).
pub async fn disconnect(
    State(s): State<StoresState>,
    ctx: Option<Extension<TenantContext>>,
    Path(id): Path<String>,
) -> HandlerResult {
    assert_enabled()?;
    let t = tenant(&ctx)?;
    let id = uuid(&id)?;
    let row = with_tenant(&s.db, t, rw(), |conn| {
        Box::pin(async move {
            let store = repo::require_store(conn, t, id).await?;
            if store.get("kind").and_then(Value::as_str) == Some("NATIVE") {
                return Err(ApiError::bad("NATIVE store cannot be disconnected (BR-20)"));
            }
            let updated: (Value,) = sqlx::query_as(
                r#"UPDATE "Store" SET status='DISCONNECTED',
                     "healthState"='DISCONNECTED', "updatedAt"=now()
                   WHERE tenant_id=$1::uuid AND id=$2
                   RETURNING row_to_json("Store")"#,
            )
            .bind(t)
            .bind(id)
            .fetch_one(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            sqlx::query(
                r#"INSERT INTO "StoreHealthCheck" (id, tenant_id, "storeId",
                     state, reason, reachable, authenticated,
                     "permissionsOk", "createdAt", "updatedAt")
                   VALUES (gen_random_uuid(),$1::uuid,$2,'DISCONNECTED',
                     'disabled',false,false,false,now(),now())"#,
            )
            .bind(t)
            .bind(id)
            .execute(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            Ok::<_, ApiError>(repo::sanitize(updated.0))
        })
    })
    .await?;
    Ok(Json(row))
}

/// POST /api/stores/{id}/credentials — write-only rotation via
/// cipher seam; never echoes payload.
pub async fn rotate_credentials(
    State(s): State<StoresState>,
    ctx: Option<Extension<TenantContext>>,
    Path(id): Path<String>,
    Json(dto): Json<RotateCredentialsDto>,
) -> HandlerResult {
    assert_enabled()?;
    let Some(cipher) = &s.cipher else {
        return Ok(not_yet().await.1);
    };
    let enc = cipher
        .encrypt(&dto.credentials)
        .map_err(|_| ApiError(HttpError::internal()))?;
    let t = tenant(&ctx)?;
    let id = uuid(&id)?;
    with_tenant(&s.db, t, rw(), |conn| {
        Box::pin(async move {
            repo::require_store(conn, t, id).await?;
            sqlx::query(
                r#"INSERT INTO "StoreCredential" (id, tenant_id, "storeId",
                     "credentialsEnc", "rotatedAt", "createdAt", "updatedAt")
                   VALUES (gen_random_uuid(),$1::uuid,$2,$3,now(),now(),now())"#,
            )
            .bind(t)
            .bind(id)
            .bind(enc)
            .execute(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            Ok::<_, ApiError>(())
        })
    })
    .await?;
    Ok(Json(json!({"rotated": true})))
}

/// GET /api/stores/{id}/health — latest health check row or null.
pub async fn health(
    State(s): State<StoresState>,
    ctx: Option<Extension<TenantContext>>,
    Path(id): Path<String>,
) -> HandlerResult {
    assert_enabled()?;
    let t = tenant(&ctx)?;
    let id = uuid(&id)?;
    let row = with_tenant(&s.db, t, ro(), |conn| {
        Box::pin(async move {
            repo::require_store(conn, t, id).await?;
            let row: Option<(Value,)> = sqlx::query_as(
                r#"SELECT row_to_json(h) FROM "StoreHealthCheck" h
                   WHERE h.tenant_id=$1::uuid AND h."storeId"=$2
                   ORDER BY h."createdAt" DESC LIMIT 1"#,
            )
            .bind(t)
            .bind(id)
            .fetch_optional(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            Ok::<_, ApiError>(row.map(|r| repo::sanitize(r.0)))
        })
    })
    .await?;
    Ok(Json(row.unwrap_or(Value::Null)))
}

/// GET /api/stores/{id}/import-skips
pub async fn list_import_skips(
    State(s): State<StoresState>,
    ctx: Option<Extension<TenantContext>>,
    Path(id): Path<String>,
) -> HandlerResult {
    assert_enabled()?;
    let t = tenant(&ctx)?;
    let id = uuid(&id)?;
    let rows = with_tenant(&s.db, t, ro(), |conn| {
        Box::pin(async move {
            repo::require_store(conn, t, id).await?;
            let rows: Vec<(Value,)> = sqlx::query_as(
                r#"SELECT row_to_json(k) FROM "StoreProductImportSkip" k
                   WHERE k.tenant_id=$1::uuid AND k."storeId"=$2
                   ORDER BY k."createdAt" DESC"#,
            )
            .bind(t)
            .bind(id)
            .fetch_all(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            Ok::<_, ApiError>(
                rows.into_iter()
                    .map(|r| repo::sanitize(r.0))
                    .collect::<Vec<_>>(),
            )
        })
    })
    .await?;
    Ok(Json(Value::Array(rows)))
}

/// POST /api/stores/{id}/import-skips — idempotent upsert.
pub async fn create_import_skip(
    State(s): State<StoresState>,
    ctx: Option<Extension<TenantContext>>,
    Path(id): Path<String>,
    Json(dto): Json<CreateImportSkipDto>,
) -> HandlerResult {
    assert_enabled()?;
    let t = tenant(&ctx)?;
    let id = uuid(&id)?;
    let row = with_tenant(&s.db, t, rw(), |conn| {
        Box::pin(async move {
            repo::require_store(conn, t, id).await?;
            let row: (Value,) = sqlx::query_as(
                r#"INSERT INTO "StoreProductImportSkip" (id, tenant_id,
                     "storeId", "remoteId", note, "createdAt", "updatedAt")
                   VALUES (gen_random_uuid(),$1::uuid,$2,$3,$4,now(),now())
                   ON CONFLICT (tenant_id, "storeId", "remoteId")
                   DO UPDATE SET note=EXCLUDED.note, "updatedAt"=now()
                   RETURNING row_to_json("StoreProductImportSkip")"#,
            )
            .bind(t)
            .bind(id)
            .bind(&dto.remote_id)
            .bind(&dto.note)
            .fetch_one(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            Ok::<_, ApiError>(repo::sanitize(row.0))
        })
    })
    .await?;
    Ok(Json(row))
}

/// DELETE import-skips/{remoteId} and DELETE import-skips (clear).
pub async fn delete_import_skip(
    State(s): State<StoresState>,
    ctx: Option<Extension<TenantContext>>,
    Path((id, remote_id)): Path<(String, String)>,
) -> HandlerResult {
    assert_enabled()?;
    let t = tenant(&ctx)?;
    let id = uuid(&id)?;
    let n = with_tenant(&s.db, t, rw(), |conn| {
        Box::pin(async move {
            let r = sqlx::query(
                r#"DELETE FROM "StoreProductImportSkip"
                   WHERE tenant_id=$1::uuid AND "storeId"=$2 AND "remoteId"=$3"#,
            )
            .bind(t)
            .bind(id)
            .bind(&remote_id)
            .execute(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            Ok::<_, ApiError>(r.rows_affected())
        })
    })
    .await?;
    Ok(Json(json!({"deleted": n})))
}

/// DELETE /api/stores/{id}/import-skips — clear all.
pub async fn clear_import_skips(
    State(s): State<StoresState>,
    ctx: Option<Extension<TenantContext>>,
    Path(id): Path<String>,
) -> HandlerResult {
    assert_enabled()?;
    let t = tenant(&ctx)?;
    let id = uuid(&id)?;
    let n = with_tenant(&s.db, t, rw(), |conn| {
        Box::pin(async move {
            let r = sqlx::query(
                r#"DELETE FROM "StoreProductImportSkip"
                   WHERE tenant_id=$1::uuid AND "storeId"=$2"#,
            )
            .bind(t)
            .bind(id)
            .execute(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            Ok::<_, ApiError>(r.rows_affected())
        })
    })
    .await?;
    Ok(Json(json!({"deleted": n})))
}
