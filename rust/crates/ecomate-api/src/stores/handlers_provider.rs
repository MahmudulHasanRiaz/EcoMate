//! Provider legs (wave 14+19a): authenticated test-connection via
//! Shopify/Woo adapters (secrets only through cipher decrypt seam;
//! cipher None + stored blob = honest 501, never faked), remote
//! product SKU probe, sync enqueue seam. CUSTOM via the bridge
//! adapter (store_custom). Node: stores.service
//! testConnection + product-sync findRemoteBySku.

use std::collections::HashMap;

use axum::Json;
use axum::extract::{Extension, Path, Query, State};
use ecomate_db::with_tenant;
use ecomate_integrations::outbound::store::{ShopifyStore, StoreProvider, StoreSecrets, WooStore};
use ecomate_integrations::outbound::store_custom::CustomBridgeStore;
use serde_json::{Value, json};

use super::dto::{ApiError, HandlerResult};
use super::handlers::{StoresState, assert_enabled, ro, rw, tenant, uuid};
use super::repo;
use crate::tenant_middleware::TenantContext;

type Ctx = Option<Extension<TenantContext>>;

/// Load store row + decrypted secrets. Override credentials (Node
/// TestConnectionDto) win over stored. Stored blob without cipher
/// seam = honest 501.
pub(super) async fn load_store_secrets(
    s: &StoresState,
    t: uuid::Uuid,
    store_id: uuid::Uuid,
    override_creds: Option<&Value>,
) -> Result<(Value, StoreSecrets), ApiError> {
    let (store, blob) = with_tenant(&s.db, t, ro(), |conn| {
        Box::pin(async move {
            let store = repo::require_store(conn, t, store_id).await?;
            let row: Option<(Option<String>,)> = sqlx::query_as(
                r#"SELECT "credentialsEnc" FROM "StoreCredential"
                   WHERE tenant_id=$1::uuid AND "storeId"=$2
                   ORDER BY "createdAt" DESC LIMIT 1"#,
            )
            .bind(t)
            .bind(store_id)
            .fetch_optional(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            Ok::<_, ApiError>((store, row.and_then(|r| r.0)))
        })
    })
    .await?;
    let secrets = if let Some(creds) =
        override_creds.filter(|c| c.as_object().is_some_and(|o| !o.is_empty()))
    {
        StoreSecrets::from_value(creds)
    } else if let Some(blob) = blob.filter(|b| !b.is_empty()) {
        let cipher = s
            .cipher
            .as_ref()
            .ok_or_else(|| ApiError::not_implemented("credential decrypt seam not wired"))?;
        let plain = cipher
            .decrypt(&blob)
            .map_err(|_| ApiError::not_implemented("credential decrypt seam not wired"))?;
        StoreSecrets::from_value(&plain)
    } else {
        StoreSecrets::default()
    };
    let mut secrets = secrets;
    // Node shop fallback: reconnect blobs omit `shop`.
    if secrets.get("shop").is_none()
        && let Some(domain) = store
            .get("domainNormalised")
            .and_then(Value::as_str)
            .filter(|d| !d.is_empty())
    {
        secrets.set("shop", domain.to_string());
    }
    Ok((store, secrets))
}

/// Run adapter probe for a store kind (CUSTOM = bridge manifest).
pub(super) async fn probe_store(
    kind: &str,
    secrets: &StoreSecrets,
    settings: &Value,
) -> Result<Value, ApiError> {
    match kind {
        "SHOPIFY" => ShopifyStore::new()
            .test_connection(secrets, settings)
            .await
            .map_err(|e| ApiError::bad(e.0)),
        "WOOCOMMERCE" => WooStore::new()
            .test_connection(secrets, settings)
            .await
            .map_err(|e| ApiError::bad(e.0)),
        "CUSTOM" => CustomBridgeStore::new()
            .test_connection(secrets, settings)
            .await
            .map_err(|e| ApiError::bad(e.0)),
        other => Err(ApiError::bad(format!("Unknown store kind: {other}"))),
    }
}

/// Record health row + PENDING→CONNECTED / providerStoreId flip
/// (Node recordHealthCheck + applyProbeStoreUpdates).
pub(super) async fn record_probe(
    s: &StoresState,
    t: uuid::Uuid,
    store_id: uuid::Uuid,
    store: &Value,
    result: &Value,
) -> Result<(), ApiError> {
    let reachable = result.get("reachable").and_then(Value::as_bool) == Some(true);
    let authenticated = result.get("authenticated").and_then(Value::as_bool) == Some(true);
    let state = if authenticated {
        "HEALTHY"
    } else if reachable {
        "ATTENTION_REQUIRED"
    } else {
        "ERROR"
    };
    let reason = if authenticated {
        "ok"
    } else if reachable {
        "auth_error"
    } else {
        "store_down"
    };
    let provider_store_id = result
        .get("providerStoreId")
        .and_then(Value::as_str)
        .map(str::to_string);
    let mark_connected =
        authenticated && store.get("status").and_then(Value::as_str) == Some("PENDING");
    with_tenant(&s.db, t, rw(), |conn| {
        Box::pin(async move {
            sqlx::query(
                r#"INSERT INTO "StoreHealthCheck"
                     (id, tenant_id, "storeId", state, reason, reachable,
                      authenticated, "createdAt")
                   VALUES (gen_random_uuid(),$1::uuid,$2,$3,$4,$5,$6,now())"#,
            )
            .bind(t)
            .bind(store_id)
            .bind(state)
            .bind(reason)
            .bind(reachable)
            .bind(authenticated)
            .execute(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            sqlx::query(
                r#"UPDATE "Store" SET "healthState"=$3,
                     status=CASE WHEN $4 THEN 'CONNECTED' ELSE status END,
                     "providerStoreId"=COALESCE("providerStoreId",$5),
                     "updatedAt"=now()
                   WHERE tenant_id=$1::uuid AND id=$2"#,
            )
            .bind(t)
            .bind(store_id)
            .bind(state)
            .bind(mark_connected)
            .bind(&provider_store_id)
            .execute(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            Ok::<_, ApiError>(())
        })
    })
    .await
}

/// POST /api/stores/{id}/test-connection {credentials?}
pub async fn test_connection(
    State(s): State<StoresState>,
    ctx: Ctx,
    Path(id): Path<String>,
    body: Option<Json<Value>>,
) -> HandlerResult {
    assert_enabled()?;
    let t = tenant(&ctx)?;
    let store_id = uuid(&id)?;
    let override_creds = body
        .as_ref()
        .and_then(|Json(v)| v.get("credentials"))
        .cloned();
    let (store, secrets) = load_store_secrets(&s, t, store_id, override_creds.as_ref()).await?;
    let kind = store
        .get("kind")
        .and_then(Value::as_str)
        .unwrap_or_default();
    let settings = store.get("settings").cloned().unwrap_or_else(|| json!({}));
    let result = probe_store(kind, &secrets, &settings).await?;
    record_probe(&s, t, store_id, &store, &result).await?;
    // Webhook ensure on authenticated stored-credential probe: not
    // ported (named gap in coverage doc), never faked in response.
    Ok(Json(result))
}

/// GET /api/stores/{id}/remote-product?sku= — Node findRemoteBySku:
/// {exists, externalId?}; provider error reads exists:false.
pub async fn remote_product(
    State(s): State<StoresState>,
    ctx: Ctx,
    Path(id): Path<String>,
    Query(q): Query<HashMap<String, String>>,
) -> HandlerResult {
    assert_enabled()?;
    let env: HashMap<String, String> = std::env::vars().collect();
    if !ecomate_domain::stores::product_sync_enabled(&env) {
        return Err(ApiError::forbidden("Product sync is disabled"));
    }
    let sku = q.get("sku").cloned().unwrap_or_default();
    if sku.trim().is_empty() {
        return Err(ApiError::bad("sku is required"));
    }
    let t = tenant(&ctx)?;
    let store_id = uuid(&id)?;
    let (store, secrets) = load_store_secrets(&s, t, store_id, None).await?;
    let kind = store
        .get("kind")
        .and_then(Value::as_str)
        .unwrap_or_default();
    let settings = store.get("settings").cloned().unwrap_or_else(|| json!({}));
    let found = match kind {
        "SHOPIFY" => {
            ShopifyStore::new()
                .find_by_sku(&secrets, &settings, &sku)
                .await
        }
        "WOOCOMMERCE" => WooStore::new().find_by_sku(&secrets, &settings, &sku).await,
        "CUSTOM" => {
            CustomBridgeStore::new()
                .find_by_sku(&secrets, &settings, &sku)
                .await
        }
        other => return Err(ApiError::bad(format!("Unknown store kind: {other}"))),
    };
    Ok(Json(match found {
        Ok(Some(external_id)) => json!({"exists": true, "externalId": external_id}),
        _ => json!({"exists": false}),
    }))
}

async fn enqueue(s: &StoresState, ctx: &Ctx, id: &str, kind: &str) -> HandlerResult {
    assert_enabled()?;
    let t = tenant(ctx)?;
    let _ = uuid(id)?;
    let seam = s
        .sync_enqueue
        .clone()
        .ok_or_else(|| ApiError::not_implemented("store sync enqueue seam not wired"))?;
    let job = seam.enqueue(t, id, kind).await.map_err(ApiError::bad)?;
    Ok(Json(json!({"queued": true, "jobId": job, "kind": kind})))
}

/// POST /api/stores/{id}/sync
pub async fn sync_store(
    State(s): State<StoresState>,
    ctx: Ctx,
    Path(id): Path<String>,
) -> HandlerResult {
    enqueue(&s, &ctx, &id, "sync").await
}
/// POST /api/stores/{id}/sync-product
pub async fn sync_product(
    State(s): State<StoresState>,
    ctx: Ctx,
    Path(id): Path<String>,
) -> HandlerResult {
    enqueue(&s, &ctx, &id, "sync-product").await
}
/// POST /api/sync/stores/{id}/stock-sync
pub async fn stock_sync(
    State(s): State<StoresState>,
    ctx: Ctx,
    Path(id): Path<String>,
) -> HandlerResult {
    enqueue(&s, &ctx, &id, "stock-sync").await
}
/// POST /api/stores/sync-all
pub async fn sync_all(State(s): State<StoresState>, ctx: Ctx) -> HandlerResult {
    assert_enabled()?;
    let t = tenant(&ctx)?;
    let seam = s
        .sync_enqueue
        .clone()
        .ok_or_else(|| ApiError::not_implemented("store sync enqueue seam not wired"))?;
    let job = seam
        .enqueue(t, "", "sync-all")
        .await
        .map_err(ApiError::bad)?;
    Ok(Json(
        json!({"queued": true, "jobId": job, "kind": "sync-all"}),
    ))
}
