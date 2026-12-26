//! Sync-ops + distribution SQL legs (Node sync/distribution
//! controllers). Enqueue/provider actions stay honest 501 in mod.rs.

use axum::Json;
use axum::extract::{Extension, Path, Query, State};
use ecomate_db::with_tenant;
use serde_json::{Value, json};
use uuid::Uuid;

use super::dto::{ApiError, AvailabilityRuleDto, HandlerResult, ListQuery, ProductAvailabilityDto};
use super::handlers::{StoresState, assert_enabled, page_of, paged_meta, ro, rw, tenant, uuid};
use super::repo;
use crate::tenant_middleware::TenantContext;

/// GET /api/stores/{id}/sync-states — product/order sync counts.
pub async fn sync_states(
    State(s): State<StoresState>,
    ctx: Option<Extension<TenantContext>>,
    Path(id): Path<String>,
) -> HandlerResult {
    assert_enabled()?;
    let t = tenant(&ctx)?;
    let id = uuid(&id)?;
    let out = with_tenant(&s.db, t, ro(), |conn| {
        Box::pin(async move {
            repo::require_store(conn, t, id).await?;
            let counts: (i64, i64, i64, i64) = sqlx::query_as(
                r#"SELECT
                  (SELECT count(*) FROM "StoreProductMapping"
                    WHERE tenant_id=$1::uuid AND "storeId"=$2),
                  (SELECT count(*) FROM "StoreOrderMapping"
                    WHERE tenant_id=$1::uuid AND "storeId"=$2),
                  (SELECT count(*) FROM "StoreWebhookFailure"
                    WHERE tenant_id=$1::uuid AND "storeId"=$2 AND status='OPEN'),
                  (SELECT count(*) FROM "SyncAttempt"
                    WHERE tenant_id=$1::uuid AND "storeId"=$2 AND status='PENDING')"#,
            )
            .bind(t)
            .bind(id)
            .fetch_one(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            Ok::<_, ApiError>(json!({
                "counts": {"synced": counts.0, "failed": counts.2,
                           "pending": counts.3},
                "orderCounts": {"synced": counts.1, "failed": counts.2,
                                "pending": counts.3},
            }))
        })
    })
    .await?;
    Ok(Json(out))
}

/// GET /api/stores/{id}/products — mapped/assigned products paged.
pub async fn store_products(
    State(s): State<StoresState>,
    ctx: Option<Extension<TenantContext>>,
    Path(id): Path<String>,
    Query(q): Query<ListQuery>,
) -> HandlerResult {
    assert_enabled()?;
    let t = tenant(&ctx)?;
    let id = uuid(&id)?;
    let (page, per) = page_of(&q);
    let search = q.search.clone().unwrap_or_default();
    let (rows, total) = with_tenant(&s.db, t, ro(), |conn| {
        Box::pin(async move {
            repo::require_store(conn, t, id).await?;
            let offset = (page - 1) * per;
            let rows: Vec<(Value, i64)> = sqlx::query_as(
                r#"SELECT (to_jsonb(p) || jsonb_build_object(
                      'assigned', a.id IS NOT NULL,
                      'mapped', m.id IS NOT NULL)) AS j,
                    count(*) OVER () AS total
                   FROM "Product" p
                   LEFT JOIN "ProductStoreAssignment" a
                     ON a.tenant_id=$1::uuid AND a."storeId"=$2
                    AND a."productId"=p.id
                   LEFT JOIN "StoreProductMapping" m
                     ON m.tenant_id=$1::uuid AND m."storeId"=$2
                    AND m."productId"=p.id
                   WHERE p.tenant_id=$1::uuid AND (a.id IS NOT NULL OR m.id IS NOT NULL)
                     AND ($3 = '' OR p.name ILIKE '%' || $3 || '%'
                          OR p.sku ILIKE '%' || $3 || '%')
                   ORDER BY p.name LIMIT $4 OFFSET $5"#,
            )
            .bind(t)
            .bind(id)
            .bind(&search)
            .bind(per)
            .bind(offset)
            .fetch_all(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            let total = rows.first().map(|r| r.1).unwrap_or(0);
            Ok::<_, ApiError>((
                rows.into_iter()
                    .map(|r| repo::sanitize(r.0))
                    .collect::<Vec<_>>(),
                total,
            ))
        })
    })
    .await?;
    Ok(paged_meta(rows, total, page, per))
}

/// GET /api/stores/{id}/order-sync-rows — failed/pending chips.
pub async fn order_sync_rows(
    State(s): State<StoresState>,
    ctx: Option<Extension<TenantContext>>,
    Path(id): Path<String>,
    Query(q): Query<ListQuery>,
) -> HandlerResult {
    assert_enabled()?;
    let t = tenant(&ctx)?;
    let id = uuid(&id)?;
    let (page, per) = page_of(&q);
    let pending = q.state.as_deref() == Some("pending");
    let (rows, total) = with_tenant(&s.db, t, ro(), |conn| {
        Box::pin(async move {
            repo::require_store(conn, t, id).await?;
            if pending {
                repo::page(
                    conn,
                    t,
                    "SyncAttempt",
                    r#"AND t."storeId"::text = $2 AND t.status::text = 'PENDING'"#,
                    r#"t."createdAt" DESC"#,
                    page,
                    per,
                    &[Some(id.to_string())],
                )
                .await
            } else {
                repo::page(
                    conn,
                    t,
                    "StoreWebhookFailure",
                    r#"AND t."storeId"::text = $2 AND t.status::text = 'OPEN'"#,
                    r#"t."lastSeenAt" DESC"#,
                    page,
                    per,
                    &[Some(id.to_string())],
                )
                .await
            }
        })
    })
    .await?;
    Ok(paged_meta(rows, total, page, per))
}

/// Generic sync-ops paged list (attempts/issues/overrides/runs).
macro_rules! sync_list {
    ($name:ident, $table:literal, $order:literal) => {
        pub async fn $name(
            State(s): State<StoresState>,
            ctx: Option<Extension<TenantContext>>,
            Query(q): Query<ListQuery>,
        ) -> HandlerResult {
            let t = tenant(&ctx)?;
            let (page, per) = page_of(&q);
            let store_id = q.store_id.clone();
            let (rows, total) = with_tenant(&s.db, t, ro(), |conn| {
                Box::pin(async move {
                    repo::page(
                        conn,
                        t,
                        $table,
                        "AND ($2::text IS NULL OR t.\"storeId\"::text = $2)",
                        $order,
                        page,
                        per,
                        std::slice::from_ref(&store_id),
                    )
                    .await
                })
            })
            .await?;
            Ok(paged_meta(rows, total, page, per))
        }
    };
}
sync_list!(sync_attempts, "SyncAttempt", r#"t."createdAt" DESC"#);
// StoreSyncIssue has firstSeenAt/lastSeenAt and NO createdAt
// (insert sites + admin SyncIssueResponse); ordering by
// "createdAt" made GET /api/sync/issues 500 on every call.
sync_list!(sync_issues, "StoreSyncIssue", r#"t."lastSeenAt" DESC"#);
sync_list!(
    sync_overrides,
    "ProductStoreFieldState",
    r#"t."updatedAt" DESC"#
);
sync_list!(sync_runs, "SyncRun", r#"t."createdAt" DESC"#);

/// GET /api/sync/runs/{id}
pub async fn sync_run_detail(
    State(s): State<StoresState>,
    ctx: Option<Extension<TenantContext>>,
    Path(id): Path<String>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    let id = uuid(&id)?;
    let row = with_tenant(&s.db, t, ro(), |conn| {
        Box::pin(async move { repo::one(conn, t, "SyncRun", id).await })
    })
    .await?
    .ok_or_else(|| ApiError::not_found("Sync run not found"))?;
    Ok(Json(row))
}

/// GET /api/sync/runs/{id}/items + reason-counts.
pub async fn sync_run_items(
    State(s): State<StoresState>,
    ctx: Option<Extension<TenantContext>>,
    Path(id): Path<String>,
    Query(q): Query<ListQuery>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    let id = uuid(&id)?;
    let (page, per) = page_of(&q);
    let (rows, total) = with_tenant(&s.db, t, ro(), |conn| {
        Box::pin(async move {
            repo::page(
                conn,
                t,
                "SyncRunItem",
                r#"AND t."runId"::text = $2"#,
                r#"t."createdAt" ASC"#,
                page,
                per,
                &[Some(id.to_string())],
            )
            .await
        })
    })
    .await?;
    Ok(paged_meta(rows, total, page, per))
}

/// GET /api/sync/runs/{id}/reason-counts
pub async fn sync_run_reason_counts(
    State(s): State<StoresState>,
    ctx: Option<Extension<TenantContext>>,
    Path(id): Path<String>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    let id = uuid(&id)?;
    let rows = with_tenant(&s.db, t, ro(), |conn| {
        Box::pin(async move {
            let rows: Vec<(Option<String>, i64)> = sqlx::query_as(
                r#"SELECT reason, count(*) FROM "SyncRunItem"
                   WHERE tenant_id=$1::uuid AND "runId"=$2
                   GROUP BY reason ORDER BY count(*) DESC"#,
            )
            .bind(t)
            .bind(id)
            .fetch_all(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            Ok::<_, ApiError>(
                rows.into_iter()
                    .map(|(r, c)| json!({"reason": r, "count": c}))
                    .collect::<Vec<_>>(),
            )
        })
    })
    .await?;
    Ok(Json(Value::Array(rows)))
}

/// POST status flip helper (ignore/resolve/cancel).
async fn flip(
    s: &StoresState,
    t: Uuid,
    table: &str,
    id: Uuid,
    status: &'static str,
    not_found: &'static str,
) -> Result<Json<Value>, ApiError> {
    // None of the sync tables has "updatedAt" (StoreSyncIssue:
    // firstSeenAt/lastSeenAt; SyncAttempt/SyncRun: createdAt only,
    // per insert sites + admin response types) — setting it 500'd
    // every ignore/resolve/cancel. Touch lastSeenAt for issues,
    // status only otherwise. Ids are TEXT: compare ::text.
    let touch = if table == "StoreSyncIssue" {
        r#", "lastSeenAt"=now()"#
    } else {
        ""
    };
    let sql = format!(
        r#"UPDATE "{table}" SET status=$3{touch}
           WHERE tenant_id=$1::uuid AND id::text=$2"#
    );
    let n = with_tenant(&s.db, t, rw(), |conn| {
        Box::pin(async move {
            let r = sqlx::query(sqlx::AssertSqlSafe(sql.as_str()))
                .bind(t)
                .bind(id.to_string())
                .bind(status)
                .execute(&mut *conn)
                .await
                .map_err(repo::db_err)?;
            Ok::<_, ApiError>(r.rows_affected())
        })
    })
    .await?;
    if n == 0 {
        return Err(ApiError::not_found(not_found.to_string()));
    }
    Ok(Json(json!({"id": id, "status": status})))
}

/// POST /api/sync/attempts/{id}/ignore
pub async fn ignore_attempt(
    State(s): State<StoresState>,
    ctx: Option<Extension<TenantContext>>,
    Path(id): Path<String>,
) -> HandlerResult {
    flip(
        &s,
        tenant(&ctx)?,
        "SyncAttempt",
        uuid(&id)?,
        "IGNORED",
        "Sync attempt not found",
    )
    .await
}
/// POST /api/sync/issues/{id}/ignore
pub async fn ignore_issue(
    State(s): State<StoresState>,
    ctx: Option<Extension<TenantContext>>,
    Path(id): Path<String>,
) -> HandlerResult {
    flip(
        &s,
        tenant(&ctx)?,
        "StoreSyncIssue",
        uuid(&id)?,
        "IGNORED",
        "Sync issue not found",
    )
    .await
}
/// POST /api/sync/issues/{id}/resolve
pub async fn resolve_issue(
    State(s): State<StoresState>,
    ctx: Option<Extension<TenantContext>>,
    Path(id): Path<String>,
) -> HandlerResult {
    flip(
        &s,
        tenant(&ctx)?,
        "StoreSyncIssue",
        uuid(&id)?,
        "RESOLVED",
        "Sync issue not found",
    )
    .await
}
/// POST /api/sync/runs/{id}/cancel
pub async fn cancel_run(
    State(s): State<StoresState>,
    ctx: Option<Extension<TenantContext>>,
    Path(id): Path<String>,
) -> HandlerResult {
    flip(
        &s,
        tenant(&ctx)?,
        "SyncRun",
        uuid(&id)?,
        "CANCELLED",
        "Sync run not found",
    )
    .await
}

/// GET /api/sync/health — aggregate counts per store.
pub async fn sync_health(
    State(s): State<StoresState>,
    ctx: Option<Extension<TenantContext>>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    let rows = with_tenant(&s.db, t, ro(), |conn| {
        Box::pin(async move {
            let rows: Vec<(Value,)> = sqlx::query_as(
                r#"SELECT jsonb_build_object(
                     'storeId', s.id, 'name', s.name, 'status', s.status,
                     'healthState', s."healthState",
                     'openIssues', (SELECT count(*) FROM "StoreSyncIssue" i
                       WHERE i.tenant_id=$1::uuid AND i."storeId"=s.id
                         AND i.status='OPEN'),
                     'pendingAttempts', (SELECT count(*) FROM "SyncAttempt" a
                       WHERE a.tenant_id=$1::uuid AND a."storeId"=s.id
                         AND a.status='PENDING')) AS j
                   FROM "Store" s WHERE s.tenant_id=$1::uuid
                   ORDER BY s."createdAt" DESC"#,
            )
            .bind(t)
            .fetch_all(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            Ok::<_, ApiError>(rows.into_iter().map(|r| r.0).collect::<Vec<_>>())
        })
    })
    .await?;
    Ok(Json(Value::Array(rows)))
}

/// GET /api/sync/retention/status — row counts eligible for purge.
pub async fn retention_status(
    State(s): State<StoresState>,
    ctx: Option<Extension<TenantContext>>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    let out = with_tenant(&s.db, t, ro(), |conn| {
        Box::pin(async move {
            let counts: (i64, i64, i64) = sqlx::query_as(
                r#"SELECT
                  (SELECT count(*) FROM "SyncRun" WHERE tenant_id=$1::uuid),
                  (SELECT count(*) FROM "SyncAttempt" WHERE tenant_id=$1::uuid),
                  (SELECT count(*) FROM "StoreWebhookDelivery"
                    WHERE tenant_id=$1::uuid)"#,
            )
            .bind(t)
            .fetch_one(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            Ok::<_, ApiError>(json!({"syncRuns": counts.0,
                "syncAttempts": counts.1, "webhookDeliveries": counts.2}))
        })
    })
    .await?;
    Ok(Json(out))
}

/// GET /api/store-availability-rules
pub async fn availability_rules(
    State(s): State<StoresState>,
    ctx: Option<Extension<TenantContext>>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    let rows = with_tenant(&s.db, t, ro(), |conn| {
        Box::pin(async move {
            let rows: Vec<(Value,)> = sqlx::query_as(
                r#"SELECT row_to_json(r) FROM "StoreAvailabilityRule" r
                   WHERE r.tenant_id=$1::uuid ORDER BY r."createdAt" DESC"#,
            )
            .bind(t)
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

/// PUT /api/store-availability-rules/{categoryId} — upsert rule.
pub async fn put_availability_rule(
    State(s): State<StoresState>,
    ctx: Option<Extension<TenantContext>>,
    Path(category_id): Path<String>,
    Json(dto): Json<AvailabilityRuleDto>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    let category_id = uuid(&category_id)?;
    let row = with_tenant(&s.db, t, rw(), |conn| {
        Box::pin(async move {
            let row: (Value,) = sqlx::query_as(
                r#"INSERT INTO "StoreAvailabilityRule" (id, tenant_id,
                     "categoryId", enabled, "storeIds", mode,
                     "createdAt", "updatedAt")
                   VALUES (gen_random_uuid(),$1::uuid,$2,$3,$4,$5,now(),now())
                   ON CONFLICT (tenant_id, "categoryId") DO UPDATE SET
                     enabled=EXCLUDED.enabled, "storeIds"=EXCLUDED."storeIds",
                     mode=EXCLUDED.mode, "updatedAt"=now()
                   RETURNING row_to_json("StoreAvailabilityRule")"#,
            )
            .bind(t)
            .bind(category_id)
            .bind(dto.enabled.unwrap_or(true))
            .bind(dto.store_ids.as_deref().unwrap_or(&[]))
            .bind(&dto.mode)
            .fetch_one(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            Ok::<_, ApiError>(repo::sanitize(row.0))
        })
    })
    .await?;
    Ok(Json(row))
}

/// GET /api/products/{id}/store-availability
pub async fn product_availability(
    State(s): State<StoresState>,
    ctx: Option<Extension<TenantContext>>,
    Path(id): Path<String>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    let id = uuid(&id)?;
    let rows = with_tenant(&s.db, t, ro(), |conn| {
        Box::pin(async move {
            let rows: Vec<(Value,)> = sqlx::query_as(
                r#"SELECT row_to_json(a) FROM "ProductStoreAssignment" a
                   WHERE a.tenant_id=$1::uuid AND a."productId"=$2"#,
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
    Ok(Json(json!({"productId": id, "assignments": rows})))
}

/// PUT /api/products/{id}/store-availability — replace assignments.
pub async fn put_product_availability(
    State(s): State<StoresState>,
    ctx: Option<Extension<TenantContext>>,
    Path(id): Path<String>,
    Json(dto): Json<ProductAvailabilityDto>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    let id = uuid(&id)?;
    let store_ids: Vec<Uuid> = dto
        .store_ids
        .unwrap_or_default()
        .iter()
        .filter_map(|x| x.parse().ok())
        .collect();
    let store_ids2 = store_ids.clone();
    with_tenant(&s.db, t, rw(), |conn| {
        Box::pin(async move {
            sqlx::query(
                r#"DELETE FROM "ProductStoreAssignment"
                   WHERE tenant_id=$1::uuid AND "productId"=$2"#,
            )
            .bind(t)
            .bind(id)
            .execute(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            for store_id in &store_ids2 {
                sqlx::query(
                    r#"INSERT INTO "ProductStoreAssignment" (id, tenant_id,
                         "productId", "storeId", source, available,
                         "createdAt", "updatedAt")
                       VALUES (gen_random_uuid(),$1::uuid,$2,$3,'MANUAL',true,now(),now())
                       ON CONFLICT ("storeId", "productId") DO UPDATE SET
                         source='MANUAL', available=true, "updatedAt"=now()"#,
                )
                .bind(t)
                .bind(id)
                .bind(store_id)
                .execute(&mut *conn)
                .await
                .map_err(repo::db_err)?;
            }
            Ok::<_, ApiError>(())
        })
    })
    .await?;
    Ok(Json(json!({"productId": id, "storeIds": store_ids})))
}

/// GET /api/stores/{id}/webhook-failures — open failures paged.
pub async fn webhook_failures(
    State(s): State<StoresState>,
    ctx: Option<Extension<TenantContext>>,
    Path(id): Path<String>,
    Query(q): Query<ListQuery>,
) -> HandlerResult {
    assert_enabled()?;
    let t = tenant(&ctx)?;
    let id = uuid(&id)?;
    let (page, per) = page_of(&q);
    let (rows, total) = with_tenant(&s.db, t, ro(), |conn| {
        Box::pin(async move {
            repo::page(
                conn,
                t,
                "StoreWebhookFailure",
                r#"AND t."storeId"::text = $2"#,
                r#"t."lastSeenAt" DESC"#,
                page,
                per,
                &[Some(id.to_string())],
            )
            .await
        })
    })
    .await?;
    Ok(paged_meta(rows, total, page, per))
}

/// POST webhook-failures/{failureId}/ignore — resolve without replay.
pub async fn ignore_webhook_failure(
    State(s): State<StoresState>,
    ctx: Option<Extension<TenantContext>>,
    Path((id, failure_id)): Path<(String, String)>,
) -> HandlerResult {
    assert_enabled()?;
    let t = tenant(&ctx)?;
    let _store = uuid(&id)?;
    let failure_id = uuid(&failure_id)?;
    let n = with_tenant(&s.db, t, rw(), |conn| {
        Box::pin(async move {
            let r = sqlx::query(
                r#"UPDATE "StoreWebhookFailure" SET status='IGNORED',
                     "resolvedAt"=now()
                   WHERE tenant_id=$1::uuid AND id=$2 AND status='OPEN'"#,
            )
            .bind(t)
            .bind(failure_id)
            .execute(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            Ok::<_, ApiError>(r.rows_affected())
        })
    })
    .await?;
    if n == 0 {
        return Err(ApiError::not_found("Webhook failure not found"));
    }
    Ok(Json(json!({"ignored": true})))
}
