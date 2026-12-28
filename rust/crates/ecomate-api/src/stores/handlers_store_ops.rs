//! Wave 23 store ops (Node internal-stores / distribution /
//! store-install / store-orders controllers): release-identity,
//! availability bulk+job, Shopify install landing, import
//! image-status, sku-mappings, reconcile-orders (enqueue seam).
//! Tenant resolution for public/internal routes: Node resolves via
//! platform binding / explicit body tenant; host TenantContext is
//! used when present and must match the body tenant on release
//! (named gap, fail closed otherwise).

use std::collections::HashMap;
use std::sync::{Mutex, OnceLock};

use axum::Json;
use axum::extract::{ConnectInfo, Path, Query, State};
use axum::http::HeaderMap;
use axum::http::{StatusCode, header};
use axum::response::{IntoResponse, Response};
use ecomate_db::with_tenant;
use ecomate_domain::stores::{normalise_domain, order_sync_enabled, stores_enabled};
use ecomate_integrations::webhook::verify_shopify_install_hmac;
use serde_json::{Value, json};
use uuid::Uuid;

use super::dto::{ApiError, HandlerResult};
use super::handlers::{StoresState, assert_enabled, ro, rw, tenant, uuid};
use super::handlers_bridge::now_ms;
use super::handlers_ops::{Ctx, begin_run, finish_run, job_seam};
use super::repo;

/// POST /api/internal/stores/{storeId}/release-identity
/// {tenantId, slug} — clear identity columns + DISCONNECTED,
/// NATIVE untouched, idempotent {released, storeId}. Platform
/// service-token gated; tenant must match host context when present.
pub(crate) async fn release_identity(
    State(s): State<StoresState>,
    ConnectInfo(peer): ConnectInfo<std::net::SocketAddr>,
    headers: HeaderMap,
    ctx: Ctx,
    Path(store_id): Path<String>,
    Json(body): Json<Value>,
) -> HandlerResult {
    // Platform service-token gate (caller sends it; route is
    // public/skip-tenant in meta, body tenant is untrusted
    // without this). Direct private peer, no forwarded headers.
    {
        let expected = std::env::var("INTERNAL_SERVICE_SECRET").unwrap_or_default();
        let forwarded = headers.keys().any(|k| {
            let k = k.as_str();
            k.starts_with("x-forwarded-") || k == "forwarded"
        });
        let provided = headers
            .get("x-platform-service-token")
            .and_then(|v| v.to_str().ok())
            .unwrap_or("");
        let matches = !expected.is_empty()
            && provided.len() == expected.len()
            && provided
                .bytes()
                .zip(expected.bytes())
                .fold(0u8, |a, (x, y)| a | (x ^ y))
                == 0;
        if forwarded
            || !matches
            || !ecomate_domain::tenancy::is_private_ip(&peer.ip().to_string())
        {
            return Err(ApiError::unauthorized("Invalid platform service token"));
        }
    }
    let body_tenant = body
        .get("tenantId")
        .and_then(Value::as_str)
        .ok_or_else(|| ApiError::bad("tenantId must be a UUID"))?;
    let t = uuid(body_tenant)?;
    let slug = body.get("slug").and_then(Value::as_str).unwrap_or("");
    let slug_ok = (3..=30).contains(&slug.len())
        && slug
            .chars()
            .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '-')
        && !slug.starts_with('-')
        && !slug.ends_with('-');
    if !slug_ok {
        return Err(ApiError::bad(
            "slug must match /^[a-z0-9](?:[a-z0-9-]{1,28}[a-z0-9])$/",
        ));
    }
    if let Ok(host) = tenant(&ctx)
        && host != t
    {
        return Err(ApiError::forbidden("Tenant context required"));
    }
    let id = store_id.clone();
    let n = with_tenant(&s.db, t, rw(), |conn| {
        Box::pin(async move {
            let r = sqlx::query(
                r#"UPDATE "Store" SET "identityFingerprint"=NULL,
                     "domainNormalised"=NULL, status='DISCONNECTED',
                     "updatedAt"=now()
                   WHERE tenant_id=$1::uuid AND id=$2 AND kind<>'NATIVE'"#,
            )
            .bind(t)
            .bind(&id)
            .execute(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            Ok::<_, ApiError>(r.rows_affected())
        })
    })
    .await?;
    Ok(Json(json!({"released": n > 0, "storeId": store_id})))
}

// ── Availability bulk (Node DistributionService.bulkSet) ────────

#[derive(Clone)]
struct BulkJob {
    product_id: String,
    action: String,
    status: &'static str,
    total: i64,
    done: i64,
    failed: i64,
    error: Option<String>,
}
fn bulk_jobs() -> &'static Mutex<HashMap<String, BulkJob>> {
    static JOBS: OnceLock<Mutex<HashMap<String, BulkJob>>> = OnceLock::new();
    JOBS.get_or_init(|| Mutex::new(HashMap::new()))
}

async fn upsert_assignment(
    s: &StoresState,
    t: Uuid,
    product_id: &str,
    store_id: &str,
    available: bool,
) -> Result<(), ApiError> {
    let (pid, sid) = (product_id.to_string(), store_id.to_string());
    with_tenant(&s.db, t, rw(), |conn| {
        Box::pin(async move {
            sqlx::query(
                r#"INSERT INTO "ProductStoreAssignment" (tenant_id, id,
                     "storeId", "productId", source, available,
                     "createdAt", "updatedAt")
                   VALUES ($1::uuid,$2,$3,$4,'MANUAL',$5,now(),now())
                   ON CONFLICT ("storeId", "productId") DO UPDATE SET
                     source='MANUAL', available=EXCLUDED.available,
                     "updatedAt"=now()"#,
            )
            .bind(t)
            .bind(Uuid::new_v4().to_string())
            .bind(&sid)
            .bind(&pid)
            .bind(available)
            .execute(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            Ok::<_, ApiError>(())
        })
    })
    .await
}

/// POST /api/products/{id}/store-availability/bulk {action, confirm}
/// all_off needs confirm='DISABLE'; NATIVE excluded; >50 stores =
/// background job (Node in-memory job map, same shape here).
pub(crate) async fn bulk_availability(
    State(s): State<StoresState>,
    ctx: Ctx,
    Path(id): Path<String>,
    Json(body): Json<Value>,
) -> HandlerResult {
    assert_enabled()?;
    let t = tenant(&ctx)?;
    let _ = uuid(&id)?;
    let action = body.get("action").and_then(Value::as_str).unwrap_or("");
    if !matches!(action, "all_on" | "all_off") {
        return Err(ApiError::bad("action must be one of: all_on, all_off"));
    }
    let pid = id.clone();
    let stores = with_tenant(&s.db, t, ro(), |conn| {
        Box::pin(async move {
            let product: Option<(String,)> = sqlx::query_as(
                r#"SELECT id::text FROM "Product"
                   WHERE tenant_id=$1::uuid AND id::text=$2 LIMIT 1"#,
            )
            .bind(t)
            .bind(&pid)
            .fetch_optional(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            if product.is_none() {
                return Err(ApiError::not_found("Product not found"));
            }
            let rows: Vec<(String, String)> = sqlx::query_as(
                r#"SELECT id::text, kind::text FROM "Store"
                   WHERE tenant_id=$1::uuid ORDER BY "createdAt" ASC, id ASC"#,
            )
            .bind(t)
            .fetch_all(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            Ok::<_, ApiError>(rows)
        })
    })
    .await?;
    if action == "all_off" && body.get("confirm").and_then(Value::as_str) != Some("DISABLE") {
        return Err(ApiError::bad(
            "Disable-all requires typed confirmation: pass confirm: 'DISABLE'",
        ));
    }
    let external: Vec<String> = stores
        .iter()
        .filter(|(_, kind)| kind != "NATIVE")
        .map(|(sid, _)| sid.clone())
        .collect();
    let excluded = (stores.len() - external.len()) as i64;
    let available = action == "all_on";
    if external.len() > 50 {
        let job_id = Uuid::new_v4().to_string();
        if let Ok(mut jobs) = bulk_jobs().lock() {
            jobs.insert(
                job_id.clone(),
                BulkJob {
                    product_id: id.clone(),
                    action: action.to_string(),
                    status: "RUNNING",
                    total: external.len() as i64,
                    done: 0,
                    failed: 0,
                    error: None,
                },
            );
        }
        let (s2, jid, pid2) = (s.clone(), job_id.clone(), id.clone());
        tokio::spawn(async move {
            for sid in external {
                let ok = upsert_assignment(&s2, t, &pid2, &sid, available)
                    .await
                    .is_ok();
                if let Ok(mut jobs) = bulk_jobs().lock()
                    && let Some(job) = jobs.get_mut(&jid)
                {
                    if ok {
                        job.done += 1;
                    } else {
                        job.failed += 1;
                    }
                }
            }
            if let Ok(mut jobs) = bulk_jobs().lock()
                && let Some(job) = jobs.get_mut(&jid)
            {
                job.status = "DONE";
            }
        });
        return Ok(Json(json!({"enqueued": true, "jobId": job_id,
            "updated": 0, "total": stores.len() as i64 - excluded,
            "excludedNativeCount": excluded})));
    }
    let mut updated = 0_i64;
    for sid in &external {
        upsert_assignment(&s, t, &id, sid, available).await?;
        updated += 1;
    }
    Ok(Json(json!({"enqueued": false, "updated": updated,
        "total": external.len(), "excludedNativeCount": excluded})))
}

/// GET /api/products/{id}/store-availability/bulk/{jobId}
pub(crate) async fn bulk_availability_job(
    Path((_id, job_id)): Path<(String, String)>,
) -> HandlerResult {
    assert_enabled()?;
    let _ = uuid(&job_id)?;
    let job = bulk_jobs()
        .lock()
        .ok()
        .and_then(|jobs| jobs.get(&job_id).cloned())
        .ok_or_else(|| ApiError::not_found("Bulk job not found"))?;
    let mut out = json!({"jobId": job_id, "productId": job.product_id,
        "action": job.action, "status": job.status, "total": job.total,
        "done": job.done, "failed": job.failed});
    if let Some(e) = job.error
        && let Some(o) = out.as_object_mut()
    {
        o.insert("error".into(), json!(e));
    }
    Ok(Json(out))
}

// ── Shopify install landing ─────────────────────────────────────

fn escape_html(s: &str) -> String {
    s.replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace('"', "&quot;")
}

/// GET /api/store-install?shop&hmac&timestamp — verify install HMAC
/// with the resolved SHOPIFY store's secret, render confirmation.
/// No platform-binding resolver in StoresState: host TenantContext
/// required, absence = generic 404 (named gap). state present = 401.
pub(crate) async fn store_install(
    State(s): State<StoresState>,
    ctx: Ctx,
    Query(q): Query<HashMap<String, String>>,
) -> Response {
    let shop = q.get("shop").cloned().unwrap_or_default();
    let Some(domain) = normalise_domain(Some(&shop)) else {
        return ApiError::not_found("Store not found").into_response();
    };
    if q.get("state").is_some_and(|v| !v.is_empty()) {
        return ApiError::unauthorized("Unauthorized").into_response();
    }
    let Ok(t) = tenant(&ctx) else {
        return ApiError::not_found("Store not found").into_response();
    };
    let dom = domain.clone();
    let found = with_tenant(&s.db, t, ro(), |conn| {
        Box::pin(async move {
            let store: Option<(String, String, Option<String>)> = sqlx::query_as(
                r#"SELECT s.id::text, s.name, c."credentialsEnc"
                   FROM "Store" s
                   LEFT JOIN LATERAL (SELECT "credentialsEnc"
                     FROM "StoreCredential" WHERE tenant_id=$1::uuid
                       AND "storeId"=s.id ORDER BY "createdAt" DESC
                     LIMIT 1) c ON true
                   WHERE s.tenant_id=$1::uuid AND s.kind='SHOPIFY'
                     AND s."domainNormalised"=$2
                   ORDER BY s."createdAt" ASC, s.id ASC LIMIT 1"#,
            )
            .bind(t)
            .bind(&dom)
            .fetch_optional(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            Ok::<_, ApiError>(store)
        })
    })
    .await;
    let Ok(Some((_id, name, blob))) = found else {
        return ApiError::not_found("Store not found").into_response();
    };
    let secret = blob
        .filter(|b| !b.is_empty())
        .and_then(|b| s.cipher.as_ref().and_then(|c| c.decrypt(&b).ok()))
        .and_then(|v| {
            v.get("webhookSecret")
                .or_else(|| v.get("clientSecret"))
                .and_then(Value::as_str)
                .map(str::to_string)
        })
        .unwrap_or_default();
    let pairs: Vec<(&str, &str)> = q.iter().map(|(k, v)| (k.as_str(), v.as_str())).collect();
    let fresh = q
        .get("timestamp")
        .and_then(|v| v.parse::<f64>().ok())
        .is_some_and(|ts| (now_ms() as f64 - ts * 1000.0).abs() <= 24.0 * 3600.0 * 1000.0);
    if verify_shopify_install_hmac(&pairs, &secret).is_err() || !fresh {
        return ApiError::unauthorized("Unauthorized").into_response();
    }
    let safe_shop = escape_html(&domain);
    let safe_name = escape_html(&name);
    let display = if safe_name.is_empty() {
        safe_shop.clone()
    } else {
        safe_name
    };
    (
        StatusCode::OK,
        [(header::CONTENT_TYPE, "text/html; charset=utf-8")],
        format!(
            "<!DOCTYPE html><html lang=\"en\"><head><meta charset=\"utf-8\"><title>Store connected</title></head><body style=\"font-family:sans-serif;max-width:560px;margin:48px auto;padding:0 16px\"><h1>Store connected</h1><p><strong>{display}</strong> ({safe_shop}) is now linked to EcoMate.</p><p>Next step: open EcoMate → Sales Channels → Stores, select this store and run <strong>Test Connection</strong>, then configure sync.</p></body></html>"
        ),
    )
        .into_response()
}

/// GET /api/stores/{id}/import/runs/{runId}/image-status — counts
/// from IMAGES_OK/PARTIAL/FAILED run-item reason suffixes (Node).
pub(crate) async fn import_image_status(
    State(s): State<StoresState>,
    ctx: Ctx,
    Path((id, run_id)): Path<(String, String)>,
) -> HandlerResult {
    assert_enabled()?;
    let t = tenant(&ctx)?;
    let _ = uuid(&id)?;
    let _ = uuid(&run_id)?;
    let (sid, rid) = (id.clone(), run_id.clone());
    let out = with_tenant(&s.db, t, ro(), |conn| {
        Box::pin(async move {
            let batch: Option<(Option<String>, Option<Value>)> = sqlx::query_as(
                r#"SELECT "storeId", metadata FROM "SyncRun"
                   WHERE tenant_id=$1::uuid AND id=$2 LIMIT 1"#,
            )
            .bind(t)
            .bind(&rid)
            .fetch_optional(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            let Some((store_id, metadata)) = batch else {
                return Err(ApiError::bad(format!("No run {rid}.")));
            };
            if store_id.as_deref() != Some(sid.as_str()) {
                return Err(ApiError::bad(format!(
                    "Run {rid} does not belong to this store."
                )));
            }
            let total = metadata
                .as_ref()
                .and_then(|m| m.get("import"))
                .and_then(|i| i.get("imageJobsTotal"))
                .and_then(Value::as_i64)
                .unwrap_or(0);
            let rows: Vec<(Option<String>, i64)> = sqlx::query_as(
                r#"SELECT i.reason, count(*) FROM "SyncRunItem" i
                   JOIN "SyncRun" c ON c.tenant_id=$1::uuid AND c.id=i."runId"
                   WHERE i.tenant_id=$1::uuid
                     AND (i."runId"=$2 OR c."parentRunId"=$2)
                   GROUP BY i.reason"#,
            )
            .bind(t)
            .bind(&rid)
            .fetch_all(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            let (mut completed, mut failed, mut downloaded, mut failed_images) =
                (0_i64, 0_i64, 0_i64, 0_i64);
            for (reason, count) in rows {
                let reason = reason.unwrap_or_default();
                let (prefix, detail) = match reason.split_once(':') {
                    Some((p, d)) => (p, d),
                    None => (reason.as_str(), ""),
                };
                match prefix {
                    "IMAGES_OK" => {
                        completed += count;
                        downloaded += count * detail.parse::<i64>().unwrap_or(0);
                    }
                    "IMAGES_PARTIAL" => {
                        completed += count;
                        let mut it = detail.split('/');
                        downloaded += count * it.next().and_then(|v| v.parse().ok()).unwrap_or(0);
                        failed_images +=
                            count * it.next().and_then(|v| v.parse().ok()).unwrap_or(0);
                    }
                    "IMAGES_FAILED" => {
                        completed += count;
                        failed += count;
                        failed_images += count * detail.parse::<i64>().unwrap_or(0);
                    }
                    _ => {}
                }
            }
            Ok::<_, ApiError>(json!({"total": total, "completed": completed,
                "pending": (total - completed).max(0), "failed": failed,
                "downloaded": downloaded, "failedImages": failed_images}))
        })
    })
    .await?;
    Ok(Json(out))
}

fn order_gate() -> Result<(), ApiError> {
    let env: HashMap<String, String> = std::env::vars().collect();
    if stores_enabled(&env) && order_sync_enabled(&env) {
        Ok(())
    } else {
        Err(ApiError::forbidden("Store order sync is disabled"))
    }
}

/// POST /api/stores/{id}/sku-mappings {sku, productId?, variantId?}
/// — upsert SKU mapping + UNMATCHED_SKU issue note (BR-17: past
/// items never rewritten). Table shape verify at golden.
pub(crate) async fn sku_mappings(
    State(s): State<StoresState>,
    ctx: Ctx,
    Path(id): Path<String>,
    Json(body): Json<Value>,
) -> HandlerResult {
    order_gate()?;
    let t = tenant(&ctx)?;
    let store_uuid = uuid(&id)?;
    let sku = body
        .get("sku")
        .and_then(Value::as_str)
        .filter(|v| !v.is_empty())
        .ok_or_else(|| ApiError::bad("sku is required"))?
        .to_string();
    let product_id = body
        .get("productId")
        .and_then(Value::as_str)
        .filter(|v| !v.is_empty())
        .map(str::to_string);
    let variant_id = body
        .get("variantId")
        .and_then(Value::as_str)
        .filter(|v| !v.is_empty())
        .map(str::to_string);
    if product_id.is_none() && variant_id.is_none() {
        return Err(ApiError::bad("productId or variantId is required"));
    }
    let (sid, sku2, pid, vid) = (id.clone(), sku.clone(), product_id, variant_id);
    let row = with_tenant(&s.db, t, rw(), |conn| {
        Box::pin(async move {
            repo::require_store(conn, t, store_uuid)
                .await
                .map_err(|_| ApiError::not_found("Unknown store"))?;
            let row: (Value,) = sqlx::query_as(
                r#"INSERT INTO "StoreSkuMapping" (tenant_id, id, "storeId",
                     sku, "productId", "variantId", "createdAt", "updatedAt")
                   VALUES ($1::uuid,$2,$3,$4,$5,$6,now(),now())
                   ON CONFLICT (tenant_id, "storeId", sku) DO UPDATE SET
                     "productId"=EXCLUDED."productId",
                     "variantId"=EXCLUDED."variantId", "updatedAt"=now()
                   RETURNING row_to_json("StoreSkuMapping")"#,
            )
            .bind(t)
            .bind(Uuid::new_v4().to_string())
            .bind(&sid)
            .bind(&sku2)
            .bind(&pid)
            .bind(&vid)
            .fetch_one(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            // upsertIssue compact-state: bump or create OPEN.
            let object_key = format!("store:{sid}:sku:{sku2}");
            let message = format!(
                "SKU \"{sku2}\" mapped by operator — future orders resolve; past items unchanged (BR-17)."
            );
            sqlx::query(
                r#"INSERT INTO "StoreSyncIssue" (tenant_id, id, "storeId",
                     code, "objectType", "objectKey", message, status,
                     occurrences, "firstSeenAt", "lastSeenAt")
                   VALUES ($1::uuid,$2,$3,'UNMATCHED_SKU','ORDER',$4,$5,
                     'OPEN',1,now(),now())
                   ON CONFLICT (tenant_id, "storeId", code, "objectKey")
                   DO UPDATE SET occurrences="StoreSyncIssue".occurrences+1,
                     message=EXCLUDED.message, "lastSeenAt"=now(),
                     status=CASE WHEN "StoreSyncIssue".status='RESOLVED'
                       THEN 'OPEN' ELSE "StoreSyncIssue".status END"#,
            )
            .bind(t)
            .bind(Uuid::new_v4().to_string())
            .bind(&sid)
            .bind(&object_key)
            .bind(&message)
            .execute(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            Ok::<_, ApiError>(repo::sanitize(row.0))
        })
    })
    .await?;
    Ok(Json(row))
}

/// POST /api/stores/{id}/reconcile-orders {windowDays?, wideningReason?}
/// — RECONCILE run + order-reconcile enqueue (seam; checked first).
pub(crate) async fn reconcile_orders(
    State(s): State<StoresState>,
    ctx: Ctx,
    Path(id): Path<String>,
    body: Option<Json<Value>>,
) -> HandlerResult {
    order_gate()?;
    let t = tenant(&ctx)?;
    let _ = uuid(&id)?;
    let body = body.map(|Json(v)| v).unwrap_or_else(|| json!({}));
    let window = body.get("windowDays").and_then(Value::as_i64);
    if let Some(w) = window
        && !(1..=30).contains(&w)
    {
        return Err(ApiError::bad("windowDays must not be greater than 30"));
    }
    let seam = job_seam(&s)?;
    let run_id = begin_run(&s, t, "RECONCILE", "MANUAL", Some(&id)).await?;
    let job_id = format!("order-reconcile:{id}:{run_id}");
    let payload = json!({"runId": run_id, "storeId": id,
        "requestedDays": window,
        "wideningReason": body.get("wideningReason")});
    if seam
        .enqueue_job(t, "store-reconcile", "order-reconcile", payload, &job_id)
        .await
        .is_err()
    {
        finish_run(&s, t, &run_id, true).await;
        return Err(ApiError::unavailable("Sync queue unavailable"));
    }
    Ok(Json(json!({"runId": run_id})))
}

#[cfg(test)]
#[allow(clippy::unwrap_used)]
mod tests {
    use super::*;

    #[test]
    fn escape_html_node_shape() {
        assert_eq!(escape_html("<a&\"b\">"), "&lt;a&amp;&quot;b&quot;&gt;");
    }
}
