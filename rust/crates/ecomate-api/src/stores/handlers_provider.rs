//! Provider legs (wave 14): test-connection probe + sync enqueue
//! seam. Node testConnection: provider probe, health row, PENDING→
//! CONNECTED on authenticated. Here reachability is real HTTP;
//! authenticated stays false until provider adapter + cipher seam
//! land — never faked. Sync enqueue behind trait; None = 501.

use axum::Json;
use axum::extract::{Extension, Path, State};
use ecomate_db::with_tenant;
use serde_json::{Value, json};

use super::dto::{ApiError, HandlerResult};
use super::handlers::{StoresState, assert_enabled, ro, rw, tenant, uuid};
use super::repo;
use crate::tenant_middleware::TenantContext;

type Ctx = Option<Extension<TenantContext>>;

/// POST /api/stores/{id}/test-connection
pub async fn test_connection(
    State(s): State<StoresState>,
    ctx: Ctx,
    Path(id): Path<String>,
) -> HandlerResult {
    assert_enabled()?;
    let t = tenant(&ctx)?;
    let store_id = uuid(&id)?;
    let provider = s
        .provider
        .clone()
        .ok_or_else(|| ApiError::not_implemented("store provider client not wired"))?;
    let id2 = id.clone();
    let store = with_tenant(&s.db, t, ro(), |conn| {
        Box::pin(async move {
            let row: Option<(Value,)> = sqlx::query_as(
                r#"SELECT row_to_json(s) FROM "Store" s
                   WHERE s.tenant_id=$1::uuid AND s.id=$2 LIMIT 1"#,
            )
            .bind(t)
            .bind(store_id)
            .fetch_optional(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            let _ = &id2;
            Ok::<_, ApiError>(row.map(|r| r.0))
        })
    })
    .await?
    .ok_or_else(|| ApiError::not_found("Store not found"))?;
    let domain = store
        .get("domainNormalised")
        .or_else(|| store.get("domain"))
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();
    let probe = provider
        .store_probe(&domain)
        .await
        .map_err(|e| ApiError::bad(e.0))?;
    let reachable = probe.get("reachable").and_then(Value::as_bool) == Some(true);
    // Health row (Node recordHealthCheck vocabulary).
    let state = if reachable {
        "ATTENTION_REQUIRED"
    } else {
        "ERROR"
    };
    let reason = if reachable {
        "auth_error"
    } else {
        "store_down"
    };
    with_tenant(&s.db, t, rw(), |conn| {
        Box::pin(async move {
            sqlx::query(
                r#"INSERT INTO "StoreHealthCheck"
                     (id, tenant_id, "storeId", state, reason, reachable,
                      authenticated, "createdAt")
                   VALUES (gen_random_uuid(),$1::uuid,$2,$3,$4,$5,false,now())"#,
            )
            .bind(t)
            .bind(store_id)
            .bind(state)
            .bind(reason)
            .bind(reachable)
            .execute(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            Ok::<_, ApiError>(())
        })
    })
    .await?;
    Ok(Json(json!({
        "reachable": reachable,
        "authenticated": false,
        "permissionsOk": false,
        "mediaReachable": reachable,
        "detail": {"probe": probe,
            "note": "authenticated leg needs provider adapter + cipher seam"},
    })))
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
