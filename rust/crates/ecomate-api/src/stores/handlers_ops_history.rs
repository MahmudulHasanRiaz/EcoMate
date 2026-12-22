//! Wave 23 sync-ops reads + webhook-failure replay (Node
//! sync-ops overrides/history + product-history, webhook-failures
//! replay): pure SQL reads; replay enqueue via job seam checked
//! before run creation.

use std::collections::HashMap;

use axum::Json;
use axum::extract::{Path, Query, State};
use ecomate_db::with_tenant;
use serde_json::{Value, json};

use super::dto::{ApiError, HandlerResult};
use super::handlers::{StoresState, ro, tenant, uuid};
use super::handlers_ops::{Ctx, begin_run, finish_run, gate, job_seam};
use super::repo;

/// GET /api/sync/overrides/history?storeId&take — override audit
/// SyncRunItems humanized + deduped; fallback = drift queue rows.
/// Actor name resolution omitted (actorId kept, named gap).
pub(crate) async fn overrides_history(
    State(s): State<StoresState>,
    ctx: Ctx,
    Query(q): Query<HashMap<String, String>>,
) -> HandlerResult {
    gate()?;
    let t = tenant(&ctx)?;
    let store_id = q.get("storeId").cloned();
    let take = q
        .get("take")
        .and_then(|v| v.parse::<i64>().ok())
        .unwrap_or(100)
        .clamp(1, 500);
    let (items, states) = with_tenant(&s.db, t, ro(), |conn| {
        Box::pin(async move {
            let items: Vec<(Value,)> = sqlx::query_as(
                r#"SELECT row_to_json(i) FROM "SyncRunItem" i
                   WHERE i.tenant_id=$1::uuid AND i.reason LIKE 'override:%'
                     AND ($2::text IS NULL OR i."storeId"=$2)
                   ORDER BY i."createdAt" DESC, i.id DESC LIMIT $3"#,
            )
            .bind(t)
            .bind(&store_id)
            .bind(take)
            .fetch_all(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            let states: Vec<(Value,)> = sqlx::query_as(
                r#"SELECT row_to_json(f) FROM "ProductStoreFieldState" f
                   WHERE f.tenant_id=$1::uuid
                     AND f.ownership IN ('EXTERNAL','CONFLICT')
                     AND ($2::text IS NULL OR f."storeId"=$2)
                   ORDER BY f."updatedAt" DESC, f.id DESC LIMIT $3"#,
            )
            .bind(t)
            .bind(&store_id)
            .bind(take)
            .fetch_all(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            Ok::<_, ApiError>((
                items
                    .into_iter()
                    .map(|r| repo::sanitize(r.0))
                    .collect::<Vec<_>>(),
                states
                    .into_iter()
                    .map(|r| repo::sanitize(r.0))
                    .collect::<Vec<_>>(),
            ))
        })
    })
    .await?;
    if items.is_empty() {
        let out: Vec<Value> = states
            .into_iter()
            .map(|mut x| {
                if let Some(o) = x.as_object_mut() {
                    o.insert(
                        "status".into(),
                        o.get("ownership").cloned().unwrap_or(Value::Null),
                    );
                    o.insert("objectType".into(), json!("PRODUCT"));
                    o.insert(
                        "reason".into(),
                        json!("Override detected — awaiting review"),
                    );
                    o.insert(
                        "createdAt".into(),
                        o.get("updatedAt").cloned().unwrap_or(Value::Null),
                    );
                }
                x
            })
            .collect();
        return Ok(Json(Value::Array(out)));
    }
    let mut out: Vec<Value> = Vec::new();
    for mut row in items {
        let reason = row
            .get("reason")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string();
        let action = reason
            .strip_prefix("override:")
            .and_then(|r| r.split_whitespace().next())
            .unwrap_or("");
        let label = match action {
            "reset" => "EcoMate value restored",
            "keep" => "External value kept",
            _ => "Override applied",
        };
        if let Some(o) = row.as_object_mut() {
            o.insert("reason".into(), json!(format!("{label} by System")));
            o.insert("actorName".into(), json!("System"));
            o.insert("occurrences".into(), json!(1));
        }
        let key = format!(
            "{}|{}|{}|{}|{}",
            row.get("storeId").and_then(Value::as_str).unwrap_or(""),
            row.get("productId").and_then(Value::as_str).unwrap_or(""),
            row.get("field")
                .and_then(Value::as_str)
                .unwrap_or_else(|| row.get("objectType").and_then(Value::as_str).unwrap_or("")),
            row.get("status").and_then(Value::as_str).unwrap_or(""),
            label
        );
        if let Some(prev) = out.iter_mut().find(|p: &&mut Value| {
            p.get("_dedupeKey").and_then(Value::as_str) == Some(key.as_str())
        }) {
            let n = prev.get("occurrences").and_then(Value::as_i64).unwrap_or(1) + 1;
            if let Some(o) = prev.as_object_mut() {
                o.insert("occurrences".into(), json!(n));
            }
        } else {
            if let Some(o) = row.as_object_mut() {
                o.insert("_dedupeKey".into(), json!(key));
            }
            out.push(row);
        }
    }
    for row in &mut out {
        if let Some(o) = row.as_object_mut() {
            o.remove("_dedupeKey");
        }
    }
    Ok(Json(Value::Array(out)))
}

/// GET /api/sync/product-history?storeId&productId — field states
/// (hashes stripped, externalValue kept), last 100 run items, mapping.
pub(crate) async fn product_history(
    State(s): State<StoresState>,
    ctx: Ctx,
    Query(q): Query<HashMap<String, String>>,
) -> HandlerResult {
    gate()?;
    let t = tenant(&ctx)?;
    let store_id = q.get("storeId").cloned().unwrap_or_default();
    let product_id = q.get("productId").cloned().unwrap_or_default();
    let (sid, pid) = (store_id.clone(), product_id.clone());
    let out = with_tenant(&s.db, t, ro(), |conn| {
        Box::pin(async move {
            let states: Vec<(Value,)> = sqlx::query_as(
                r#"SELECT row_to_json(f) FROM "ProductStoreFieldState" f
                   WHERE f.tenant_id=$1::uuid AND f."storeId"=$2
                     AND f."productId"=$3 ORDER BY f.field ASC, f.id ASC"#,
            )
            .bind(t)
            .bind(&sid)
            .bind(&pid)
            .fetch_all(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            let items: Vec<(Value,)> = sqlx::query_as(
                r#"SELECT row_to_json(i) FROM "SyncRunItem" i
                   WHERE i.tenant_id=$1::uuid AND i."storeId"=$2
                     AND i."productId"=$3
                   ORDER BY i."createdAt" DESC, i.id DESC LIMIT 100"#,
            )
            .bind(t)
            .bind(&sid)
            .bind(&pid)
            .fetch_all(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            let mapping: Option<(Value,)> = sqlx::query_as(
                r#"SELECT row_to_json(m) FROM "StoreProductMapping" m
                   WHERE m.tenant_id=$1::uuid AND m."storeId"=$2
                     AND m."productId"=$3 LIMIT 1"#,
            )
            .bind(t)
            .bind(&sid)
            .bind(&pid)
            .fetch_optional(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            let states: Vec<Value> = states
                .into_iter()
                .map(|r| {
                    let mut v = repo::sanitize(r.0);
                    if let Some(o) = v.as_object_mut() {
                        o.remove("baselineHash");
                        o.remove("externalHash");
                        o.remove("ecoMateHashAtRebase");
                    }
                    v
                })
                .collect();
            Ok::<_, ApiError>(json!({
                "storeId": sid, "productId": pid,
                "mapping": mapping.map(|r| repo::sanitize(r.0)),
                "states": states,
                "items": items.into_iter().map(|r| repo::sanitize(r.0)).collect::<Vec<_>>(),
            }))
        })
    })
    .await?;
    Ok(Json(out))
}

/// POST webhook-failures/{failureId}/replay — OPEN + replayable
/// reason + externalOrderId gates (Node messages), then run +
/// ingest-retry enqueue (seam checked before run creation).
pub(crate) async fn replay_webhook_failure(
    State(s): State<StoresState>,
    ctx: Ctx,
    Path((id, failure_id)): Path<(String, String)>,
) -> HandlerResult {
    super::handlers::assert_enabled()?;
    let t = tenant(&ctx)?;
    let _ = uuid(&id)?;
    let _ = uuid(&failure_id)?;
    let fid = failure_id.clone();
    let row = with_tenant(&s.db, t, ro(), |conn| {
        Box::pin(async move {
            let row: Option<(Value, i64)> = sqlx::query_as(
                r#"SELECT row_to_json(f),
                     floor(extract(epoch FROM (now() - f."firstSeenAt"))
                       / 86400)::bigint
                   FROM "StoreWebhookFailure" f
                   WHERE f.tenant_id=$1::uuid AND f.id=$2 LIMIT 1"#,
            )
            .bind(t)
            .bind(&fid)
            .fetch_optional(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            Ok::<_, ApiError>(row.map(|(j, age)| (repo::sanitize(j), age)))
        })
    })
    .await?;
    let Some((row, age_days)) =
        row.filter(|(r, _)| r.get("storeId").and_then(Value::as_str) == Some(id.as_str()))
    else {
        return Err(ApiError::not_found("Webhook failure not found"));
    };
    let status = row.get("status").and_then(Value::as_str).unwrap_or("");
    if status != "OPEN" {
        return Err(ApiError::conflict(format!("Webhook failure is {status}")));
    }
    let reason = row.get("reason").and_then(Value::as_str).unwrap_or("");
    if !matches!(reason, "ENQUEUE_FAILED" | "INGEST_FAILED") {
        return Err(ApiError::conflict(format!(
            "Cannot replay a {reason} failure"
        )));
    }
    let external_order_id = row
        .get("payload")
        .and_then(|p| p.get("externalOrderId"))
        .and_then(Value::as_str)
        .filter(|v| !v.is_empty())
        .ok_or_else(|| ApiError::conflict("Failure has no external order id to re-fetch"))?
        .to_string();
    let seam = job_seam(&s)?;
    let window = (age_days + 1).clamp(1, 30);
    let run_id = begin_run(&s, t, "ORDER_INGEST", "RETRY", Some(&id)).await?;
    let job_id = format!(
        "webhook-retry:{}",
        row.get("deliveryKey")
            .and_then(Value::as_str)
            .unwrap_or(&failure_id)
    );
    let mut payload = json!({"runId": run_id, "storeId": id,
        "replayFailureId": failure_id, "externalOrderId": external_order_id,
        "replayWindowDays": window});
    if let Some(dk) = row.get("deliveryKey").and_then(Value::as_str)
        && let Some(o) = payload.as_object_mut()
    {
        o.insert("deliveryKey".into(), json!(dk));
    }
    if seam
        .enqueue_job(
            t,
            "store-order-ingest",
            "webhook-order-retry",
            payload,
            &job_id,
        )
        .await
        .is_err()
    {
        finish_run(&s, t, &run_id, true).await;
        return Err(ApiError::unavailable(
            "Ingest queue unavailable — replay not enqueued",
        ));
    }
    Ok(Json(
        json!({"replayed": true, "runId": run_id, "jobId": job_id}),
    ))
}
