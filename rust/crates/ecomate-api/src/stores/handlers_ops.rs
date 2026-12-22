//! Wave 23 sync-ops legs (Node sync-ops.controller + sync-retry
//! service + webhook-failures replay): publish / retention purge /
//! attempt retry / failure replay enqueue through the generic
//! SyncEnqueuer::enqueue_job seam — seam absent = honest
//! conditional 501 BEFORE any run row is created. Overrides
//! history/retry + product-history are pure SQL (Node recordAttempt
//! only, no enqueue). Column shapes: Node stores-drizzle COLS.

use std::collections::HashMap;
use std::sync::Arc;

use axum::Json;
use axum::extract::{Extension, Path, State};
use ecomate_db::with_tenant;
use ecomate_domain::stores::{product_sync_enabled, stores_enabled};
use serde_json::{Value, json};
use uuid::Uuid;

use super::dto::{ApiError, HandlerResult};
use super::handlers::{StoresState, SyncEnqueuer, ro, rw, tenant, uuid};
use super::repo;
use crate::tenant_middleware::TenantContext;

pub(super) type Ctx = Option<Extension<TenantContext>>;

/// Node sync-ops gate(): stores + product-sync runtime flags.
pub(super) fn gate() -> Result<(), ApiError> {
    let env: HashMap<String, String> = std::env::vars().collect();
    if stores_enabled(&env) && product_sync_enabled(&env) {
        Ok(())
    } else {
        Err(ApiError::forbidden("Product sync is disabled"))
    }
}

/// Job-enqueue seam or honest conditional 501 (named leg).
pub(super) fn job_seam(s: &StoresState) -> Result<Arc<dyn SyncEnqueuer>, ApiError> {
    s.sync_enqueue
        .clone()
        .filter(|e| e.supports_job_enqueue())
        .ok_or_else(|| ApiError::not_implemented("store sync job enqueue seam not wired"))
}

/// Node SyncRunService.begin: RUNNING run row, returns run id.
pub(super) async fn begin_run(
    s: &StoresState,
    t: Uuid,
    scope: &str,
    trigger: &str,
    store_id: Option<&str>,
) -> Result<String, ApiError> {
    let run_id = Uuid::new_v4().to_string();
    let (rid, sc, tr, sid) = (
        run_id.clone(),
        scope.to_string(),
        trigger.to_string(),
        store_id.map(str::to_string),
    );
    with_tenant(&s.db, t, rw(), |conn| {
        Box::pin(async move {
            sqlx::query(
                r#"INSERT INTO "SyncRun" (tenant_id, id, scope, status,
                     "triggerType", "storeId", "correlationId",
                     "startedAt", "createdAt")
                   VALUES ($1::uuid,$2,$3,'RUNNING',$4,$5,$6,now(),now())"#,
            )
            .bind(t)
            .bind(&rid)
            .bind(&sc)
            .bind(&tr)
            .bind(&sid)
            .bind(Uuid::new_v4().to_string())
            .execute(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            Ok::<_, ApiError>(())
        })
    })
    .await?;
    Ok(run_id)
}

/// Finish a run FAILED/SKIPPED when its enqueue leg failed (Node
/// finishBestEffort — never strand RUNNING). Best-effort.
pub(super) async fn finish_run(s: &StoresState, t: Uuid, run_id: &str, failed: bool) {
    let rid = run_id.to_string();
    let _ = with_tenant(&s.db, t, rw(), |conn| {
        Box::pin(async move {
            sqlx::query(
                r#"UPDATE "SyncRun" SET status=$3, "failedCount"=$4,
                     "finishedAt"=now()
                   WHERE tenant_id=$1::uuid AND id=$2"#,
            )
            .bind(t)
            .bind(&rid)
            .bind(if failed { "FAILED" } else { "SKIPPED" })
            .bind(if failed { 1_i64 } else { 0 })
            .execute(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            Ok::<_, ApiError>(())
        })
    })
    .await;
}

/// Node runs.recordAttempt: PENDING attempt ledger row.
#[allow(clippy::too_many_arguments)]
pub(super) async fn record_attempt(
    s: &StoresState,
    t: Uuid,
    run_id: Option<&str>,
    store_id: Option<&str>,
    object_type: &str,
    object_key: &str,
    product_id: Option<&str>,
    field: Option<&str>,
    error: &str,
) -> Result<(), ApiError> {
    let vals: Vec<Option<String>> = [
        run_id.map(str::to_string),
        store_id.map(str::to_string),
        Some(object_type.to_string()),
        Some(object_key.to_string()),
        product_id.map(str::to_string),
        field.map(str::to_string),
        Some(error.to_string()),
    ]
    .into();
    with_tenant(&s.db, t, rw(), |conn| {
        Box::pin(async move {
            sqlx::query(
                r#"INSERT INTO "SyncAttempt" (tenant_id, id, "runId",
                     "storeId", "objectType", "objectKey", "productId",
                     field, "attemptNo", status, "errorMessage",
                     "createdAt")
                   VALUES ($1::uuid,$2,$3,$4,$5,$6,$7,$8,1,'PENDING',$9,now())"#,
            )
            .bind(t)
            .bind(Uuid::new_v4().to_string())
            .bind(&vals[0])
            .bind(&vals[1])
            .bind(&vals[2])
            .bind(&vals[3])
            .bind(&vals[4])
            .bind(&vals[5])
            .bind(&vals[6])
            .execute(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            Ok::<_, ApiError>(())
        })
    })
    .await
}

/// POST /api/sync/publish — PUBLISH run + sync-all enqueue (seam).
pub(crate) async fn publish(State(s): State<StoresState>, ctx: Ctx) -> HandlerResult {
    gate()?;
    let t = tenant(&ctx)?;
    let seam = job_seam(&s)?;
    let run_id = begin_run(&s, t, "PUBLISH", "MANUAL", None).await?;
    let job_id = format!("sync-all:{run_id}");
    if seam
        .enqueue_job(
            t,
            "store-product-sync",
            "sync-all",
            json!({"batchRunId": run_id, "scope": "PUBLISH"}),
            &job_id,
        )
        .await
        .is_err()
    {
        finish_run(&s, t, &run_id, true).await;
        return Err(ApiError::unavailable("Sync queue unavailable"));
    }
    Ok(Json(json!({"runId": run_id})))
}

/// POST /api/sync/retention/purge — enqueue only (BR-21, seam).
pub(crate) async fn retention_purge(State(s): State<StoresState>, ctx: Ctx) -> HandlerResult {
    gate()?;
    let t = tenant(&ctx)?;
    let seam = job_seam(&s)?;
    let now_ms = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0);
    seam.enqueue_job(
        t,
        "store-maintenance",
        "retention-purge",
        json!({"triggeredAt": now_ms}),
        &format!("retention-purge:{now_ms}"),
    )
    .await
    .map_err(|_| ApiError::unavailable("Sync queue unavailable"))?;
    Ok(Json(json!({"enqueued": true})))
}

fn str_list(v: &Value, key: &str) -> Vec<String> {
    v.get(key)
        .and_then(Value::as_array)
        .map(|a| {
            a.iter()
                .filter_map(|x| x.as_str().map(str::to_string))
                .collect()
        })
        .unwrap_or_default()
}

/// Node SyncRetryService.enqueueForAttempts: one RETRY run per
/// scope group (ORDER→RECONCILE, else PRODUCT), attempt rows +
/// per-attempt enqueue (seam checked by caller before any row).
async fn retry_attempts(
    s: &StoresState,
    t: Uuid,
    attempts: Vec<Value>,
    skipped_ids: Vec<String>,
) -> HandlerResult {
    if attempts.is_empty() {
        return Ok(Json(json!({"runIds": [], "retried": 0,
            "skipped": skipped_ids.len(), "skippedIds": skipped_ids})));
    }
    let seam = job_seam(s)?;
    let mut run_ids: Vec<String> = Vec::new();
    for scope in ["PRODUCT", "RECONCILE"] {
        let group: Vec<&Value> = attempts
            .iter()
            .filter(|a| {
                let ot = a.get("objectType").and_then(Value::as_str).unwrap_or("");
                (ot == "ORDER") == (scope == "RECONCILE")
            })
            .collect();
        if group.is_empty() {
            continue;
        }
        let first_store = group[0].get("storeId").and_then(Value::as_str);
        let run_id = begin_run(s, t, scope, "RETRY", first_store).await?;
        run_ids.push(run_id.clone());
        for a in group {
            let aid = a.get("id").and_then(Value::as_str).unwrap_or("");
            let store_id = a.get("storeId").and_then(Value::as_str);
            let product_id = a.get("productId").and_then(Value::as_str);
            record_attempt(
                s,
                t,
                Some(&run_id),
                store_id,
                a.get("objectType").and_then(Value::as_str).unwrap_or(""),
                a.get("objectKey").and_then(Value::as_str).unwrap_or(""),
                product_id,
                a.get("field").and_then(Value::as_str),
                &format!("retry of attempt {aid} (run {run_id})"),
            )
            .await?;
            let job = if scope == "PRODUCT" && store_id.is_some() && product_id.is_some() {
                (
                    "store-product-sync",
                    "store-sync",
                    json!({"runId": run_id, "storeId": store_id,
                           "productId": product_id, "retryOf": aid}),
                    format!("store-sync-retry-{aid}-{run_id}"),
                )
            } else if let Some(sid) = store_id {
                (
                    "store-reconcile",
                    "order-reconcile",
                    json!({"runId": run_id, "storeId": sid, "requestedDays": 3,
                           "wideningReason": format!("retry attempt {aid}")}),
                    format!("order-reconcile-retry-{aid}-{run_id}"),
                )
            } else {
                continue;
            };
            if seam
                .enqueue_job(t, job.0, job.1, job.2, &job.3.replace(':', "-"))
                .await
                .is_err()
            {
                finish_run(s, t, &run_id, true).await;
                return Err(ApiError::unavailable("Sync queue unavailable"));
            }
        }
    }
    Ok(Json(json!({"runIds": run_ids, "retried": attempts.len(),
        "skipped": skipped_ids.len(), "skippedIds": skipped_ids})))
}

async fn attempts_by_ids(
    s: &StoresState,
    t: Uuid,
    ids: Vec<String>,
) -> Result<Vec<Value>, ApiError> {
    with_tenant(&s.db, t, ro(), |conn| {
        Box::pin(async move {
            let rows: Vec<(Value,)> = sqlx::query_as(
                r#"SELECT row_to_json(a) FROM "SyncAttempt" a
                   WHERE a.tenant_id=$1::uuid AND a.id=ANY($2::text[])"#,
            )
            .bind(t)
            .bind(&ids)
            .fetch_all(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            Ok::<_, ApiError>(rows.into_iter().map(|r| repo::sanitize(r.0)).collect())
        })
    })
    .await
}

/// POST /api/sync/attempts/{id}/retry + /retry {attemptIds}.
/// SUCCESS/SKIPPED/missing are skipped (DEAD retryable by id).
pub(crate) async fn retry_attempt_one(
    State(s): State<StoresState>,
    ctx: Ctx,
    Path(id): Path<String>,
) -> HandlerResult {
    gate()?;
    let t = tenant(&ctx)?;
    let _ = uuid(&id)?;
    retry_by_ids_inner(&s, t, vec![id]).await
}
pub(crate) async fn retry_attempts_body(
    State(s): State<StoresState>,
    ctx: Ctx,
    Json(body): Json<Value>,
) -> HandlerResult {
    gate()?;
    let t = tenant(&ctx)?;
    retry_by_ids_inner(&s, t, str_list(&body, "attemptIds")).await
}
async fn retry_by_ids_inner(s: &StoresState, t: Uuid, ids: Vec<String>) -> HandlerResult {
    // Seam first: no run/attempt rows when enqueue cannot happen.
    let _ = job_seam(s)?;
    let rows = attempts_by_ids(s, t, ids.clone()).await?;
    let retryable: Vec<Value> = rows
        .iter()
        .filter(|r| {
            !matches!(
                r.get("status").and_then(Value::as_str),
                Some("SUCCESS" | "SKIPPED")
            )
        })
        .cloned()
        .collect();
    let skipped: Vec<String> = ids
        .iter()
        .filter(|id| {
            !retryable
                .iter()
                .any(|r| r.get("id").and_then(Value::as_str) == Some(id.as_str()))
        })
        .cloned()
        .collect();
    retry_attempts(s, t, retryable, skipped).await
}

/// POST /api/sync/attempts/retry-all {storeId?} — PENDING/FAILED
/// due only (DEAD excluded), bounded sweep.
pub(crate) async fn retry_all(
    State(s): State<StoresState>,
    ctx: Ctx,
    Json(body): Json<Value>,
) -> HandlerResult {
    gate()?;
    let t = tenant(&ctx)?;
    let _ = job_seam(&s)?;
    let store_id = body
        .get("storeId")
        .and_then(Value::as_str)
        .map(str::to_string);
    let rows = with_tenant(&s.db, t, ro(), |conn| {
        Box::pin(async move {
            let rows: Vec<(Value, bool)> = sqlx::query_as(
                r#"SELECT row_to_json(a),
                     (a."nextRetryAt" IS NULL OR a."nextRetryAt" <= now())
                   FROM "SyncAttempt" a
                   WHERE a.tenant_id=$1::uuid
                     AND a.status IN ('PENDING','FAILED')
                     AND ($2::text IS NULL OR a."storeId"=$2)
                   ORDER BY a."createdAt" ASC LIMIT 500"#,
            )
            .bind(t)
            .bind(&store_id)
            .fetch_all(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            Ok::<_, ApiError>(
                rows.into_iter()
                    .map(|(j, due)| (repo::sanitize(j), due))
                    .collect::<Vec<_>>(),
            )
        })
    })
    .await?;
    let (due, skipped): (Vec<Value>, Vec<String>) =
        rows.into_iter()
            .fold((Vec::new(), Vec::new()), |(mut d, mut sk), (row, due)| {
                if due {
                    d.push(row);
                } else if let Some(id) = row.get("id").and_then(Value::as_str) {
                    sk.push(id.to_string());
                }
                (d, sk)
            });
    retry_attempts(&s, t, due, skipped).await
}

/// POST /api/sync/overrides/retry {overrideIds} — re-evaluate only,
/// never resolve (BR-26): PENDING attempt per existing field state.
pub(crate) async fn retry_overrides(
    State(s): State<StoresState>,
    ctx: Ctx,
    Json(body): Json<Value>,
) -> HandlerResult {
    gate()?;
    let t = tenant(&ctx)?;
    let ids = str_list(&body, "overrideIds");
    let rows: Vec<Value> = with_tenant(&s.db, t, ro(), |conn| {
        Box::pin(async move {
            let rows: Vec<(Value,)> = sqlx::query_as(
                r#"SELECT row_to_json(f) FROM "ProductStoreFieldState" f
                   WHERE f.tenant_id=$1::uuid AND f.id=ANY($2::text[])"#,
            )
            .bind(t)
            .bind(&ids)
            .fetch_all(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            Ok::<_, ApiError>(rows.into_iter().map(|r| repo::sanitize(r.0)).collect())
        })
    })
    .await?;
    for row in &rows {
        let store_id = row.get("storeId").and_then(Value::as_str).unwrap_or("");
        let product_id = row.get("productId").and_then(Value::as_str);
        let field = row.get("field").and_then(Value::as_str).unwrap_or("");
        record_attempt(
            &s,
            t,
            None,
            Some(store_id),
            "PRODUCT",
            &format!(
                "store:{store_id}:product:{}:field:{field}",
                product_id.unwrap_or("")
            ),
            product_id,
            Some(field),
            "override-retry: re-evaluate only, never resolve (BR-26)",
        )
        .await?;
    }
    Ok(Json(json!({"requeued": rows.len(), "resolved": 0})))
}

#[cfg(test)]
#[allow(clippy::unwrap_used)]
mod tests {
    use super::*;

    #[test]
    fn str_list_extracts_strings_only() {
        let v = json!({"attemptIds": ["a", 1, "b"]});
        assert_eq!(str_list(&v, "attemptIds"), vec!["a", "b"]);
        assert!(str_list(&json!({}), "attemptIds").is_empty());
    }
}
