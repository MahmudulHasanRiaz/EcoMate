//! Thin packing handlers (Node packing.service.ts). DB locks;
//! realtime publish leg has no seam in PackingState (COVERAGE gap).
use super::dto::*;
use super::repo;
use crate::guard::AuthUser;
use crate::tenant_middleware::TenantContext;
use axum::Json;
use axum::extract::{Extension, Path, Query, State};
use ecomate_db::{AccessMode, DbPool, TxOptions, with_tenant};
use serde_json::{Value, json};
use std::collections::HashMap;
use std::sync::Arc;
use uuid::Uuid;

#[derive(Clone)]
pub struct PackingState {
    pub db: Arc<DbPool>,
}
fn tenant(ctx: &Option<Extension<TenantContext>>) -> Result<Uuid, ApiError> {
    ctx.as_ref()
        .and_then(|Extension(c)| c.tenant_id.parse().ok())
        .ok_or_else(|| ApiError::bad("Tenant context required"))
}
fn ro() -> TxOptions {
    TxOptions {
        access_mode: AccessMode::ReadOnly,
        ..Default::default()
    }
}
fn actor(user: &Option<Extension<AuthUser>>) -> (String, String) {
    match user {
        Some(Extension(u)) => (u.user_id.clone(), u.role.as_str().to_string()),
        None => (String::new(), "employee".into()),
    }
}
async fn record_event_best_effort(s: &PackingState, t: Uuid, order: &str, packer: &str, ty: &str) {
    let (order, packer, ty) = (order.to_string(), packer.to_string(), ty.to_string());
    let r = with_tenant(&s.db, t, TxOptions::default(), |conn| {
        Box::pin(async move {
            sqlx::query(
                r#"INSERT INTO "PackingEvent" AS pe (tenant_id,id,"orderId","packerId",type,"createdAt")
                   VALUES ($1,$2,$3,$4,$5::"PackingEventType",(now() AT TIME ZONE 'UTC'))
                   RETURNING pe.id"#,
            )
            .bind(t)
            .bind(Uuid::new_v4().to_string())
            .bind(&order)
            .bind(&packer)
            .bind(&ty)
            .execute(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            Ok::<_, ApiError>(())
        })
    })
    .await;
    if let Err(e) = r {
        tracing::warn!(error=?e.0.status, "packing event record failed (best-effort)");
    }
}

pub async fn queue(
    State(s): State<PackingState>,
    ctx: Option<Extension<TenantContext>>,
    Query(q): Query<QueueQuery>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    // pruneExpiredLocks best-effort, separate write tx (Node order).
    let _ = with_tenant(&s.db, t, TxOptions::default(), |conn| {
        Box::pin(async move {
            sqlx::query(
                r#"DELETE FROM "PackingLock" AS pl WHERE pl.tenant_id=$1
                   AND pl."expiresAt" IS NOT NULL
                   AND pl."expiresAt" < (now() AT TIME ZONE 'UTC') RETURNING pl.id"#,
            )
            .bind(t)
            .execute(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            Ok::<_, ApiError>(())
        })
    })
    .await;
    let search = q.search.clone();
    let out = with_tenant(&s.db, t, ro(), |conn| {
        Box::pin(async move {
            let st = repo::statuses(conn, t, &["Confirmed", "Packing Hold"]).await?;
            let (Some(conf), Some(hold)) = (st.get("Confirmed"), st.get("Packing Hold")) else {
                return Err(ApiError::not_found("Required statuses not found"));
            };
            let ids = vec![conf.clone(), hold.clone()];
            let (orders, total) = repo::queue_orders(conn, t, &ids, search.as_deref(), 100).await?;
            let (orders, catalog) = repo::assemble(conn, t, orders).await?;
            Ok::<_, ApiError>(json!({"orders": orders, "photoCatalog": catalog, "total": total}))
        })
    })
    .await?;
    Ok(Json(out))
}

pub async fn detail(
    State(s): State<PackingState>,
    ctx: Option<Extension<TenantContext>>,
    Path(id): Path<String>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    let out = with_tenant(&s.db, t, ro(), |conn| {
        Box::pin(async move {
            let st = repo::statuses(conn, t, &["Confirmed", "Packing Hold"]).await?;
            let (Some(conf), Some(hold)) = (st.get("Confirmed"), st.get("Packing Hold")) else {
                return Err(ApiError::not_found("Required statuses not found"));
            };
            let ids = vec![conf.clone(), hold.clone()];
            let Some(order) = repo::detail_order(conn, t, &ids, &id).await? else {
                return Ok::<_, ApiError>(Value::Null);
            };
            let (orders, catalog) = repo::assemble(conn, t, vec![order]).await?;
            Ok(json!({"orders": orders, "photoCatalog": catalog}))
        })
    })
    .await?;
    Ok(Json(out))
}

pub async fn open_order(
    State(s): State<PackingState>,
    ctx: Option<Extension<TenantContext>>,
    user: Option<Extension<AuthUser>>,
    Path(id): Path<String>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    let (packer, _) = actor(&user);
    let (id2, packer2) = (id.clone(), packer.clone());
    let out = with_tenant(&s.db, t, TxOptions::default(), |conn| {
        Box::pin(async move {
            let row: Option<(String, Option<String>, Option<bool>)> = sqlx::query_as(
                r#"SELECT os.name, pl."packerId",
                   (pl."expiresAt" IS NOT NULL AND (now() AT TIME ZONE 'UTC') > pl."expiresAt")
                   FROM "Order" o
                   JOIN "OrderStatus" os ON os.id=o."statusId" AND os.tenant_id=$1
                   LEFT JOIN "PackingLock" pl ON pl."orderId"=o.id AND pl.tenant_id=$1
                   WHERE o.tenant_id=$1 AND o.id=$2 AND o."trashedAt" IS NULL LIMIT 1"#,
            )
            .bind(t)
            .bind(&id2)
            .fetch_optional(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            let (status, lock_packer, expired) =
                row.ok_or_else(|| ApiError::not_found("Order not found"))?;
            if status != "Confirmed" && status != "Packing Hold" {
                return Err(ApiError::bad(
                    "Order is not in Confirmed or Packing Hold status",
                ));
            }
            if let Some(lp) = &lock_packer
                && lp != &packer2
                && expired != Some(true)
            {
                return Err(ApiError::conflict("Order is being packed by another user"));
            }
            let lock: Option<(Value,)> = sqlx::query_as(
                r#"INSERT INTO "PackingLock" AS pl (tenant_id,id,"orderId","packerId","startedAt","expiresAt")
                   VALUES ($1,$2,$3,$4,(now() AT TIME ZONE 'UTC'),
                           (now() AT TIME ZONE 'UTC') + interval '30 minutes')
                   ON CONFLICT ("orderId") DO UPDATE SET "packerId"=EXCLUDED."packerId",
                     "startedAt"=(now() AT TIME ZONE 'UTC'), "expiresAt"=EXCLUDED."expiresAt"
                   WHERE pl.tenant_id=$1
                   RETURNING jsonb_build_object('tenantId',pl.tenant_id,'id',pl.id,
                     'orderId',pl."orderId",'packerId',pl."packerId",
                     'startedAt',(pl."startedAt" AT TIME ZONE 'UTC'),
                     'expiresAt',(pl."expiresAt" AT TIME ZONE 'UTC')) AS j"#,
            )
            .bind(t)
            .bind(Uuid::new_v4().to_string())
            .bind(&id2)
            .bind(&packer2)
            .fetch_optional(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            // 0 rows = another tenant's lock on global orderId unique (P2002 in Node).
            lock.map(|r| r.0)
                .ok_or_else(|| ApiError::conflict("Unique constraint failed (PackingLock orderId)"))
        })
    })
    .await?;
    record_event_best_effort(&s, t, &id, &packer, "OPENED").await;
    Ok(Json(out))
}

pub async fn scan(
    State(s): State<PackingState>,
    ctx: Option<Extension<TenantContext>>,
    user: Option<Extension<AuthUser>>,
    Path(id): Path<String>,
    Json(d): Json<ScanBody>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    let (packer, _) = actor(&user);
    let code = d
        .code
        .ok_or_else(|| ApiError::bad("code must be a string"))?;
    let out = with_tenant(&s.db, t, TxOptions::default(), |conn| {
        Box::pin(async move {
            let lock: Option<(String,)> = sqlx::query_as(
                r#"SELECT "packerId" FROM "PackingLock" WHERE tenant_id=$1 AND "orderId"=$2 LIMIT 1"#,
            )
            .bind(t)
            .bind(&id)
            .fetch_optional(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            let (lock_packer,) =
                lock.ok_or_else(|| ApiError::bad("Order is not opened for packing"))?;
            if lock_packer != packer {
                return Err(ApiError::conflict("Order is locked by another packer"));
            }
            let order: Option<(String,)> = sqlx::query_as(
                r#"SELECT os.name FROM "Order" o
                   JOIN "OrderStatus" os ON os.id=o."statusId" AND os.tenant_id=$1
                   WHERE o.tenant_id=$1 AND o.id=$2 AND o."trashedAt" IS NULL LIMIT 1"#,
            )
            .bind(t)
            .bind(&id)
            .fetch_optional(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            let (status,) = order.ok_or_else(|| ApiError::not_found("Order not found"))?;
            if status != "Confirmed" && status != "Packing Hold" {
                return Err(ApiError::bad(
                    "Order is not in Confirmed or Packing Hold status",
                ));
            }
            let trimmed = code.trim();
            if trimmed.is_empty() || repo::is_order_reference(trimmed) {
                return Ok::<_, ApiError>(json!({"matched": false, "code": code}));
            }
            let items: Vec<(Value,)> = sqlx::query_as(
                r#"SELECT jsonb_build_object('id',oi.id,'quantity',oi.quantity,
                     'isManual',oi."isManual",'manualName',oi."manualName",
                     'productName',p.name,'variantSku',v.sku,
                     'variantProductName',vp.name) AS j
                   FROM "OrderItem" oi
                   LEFT JOIN "Product" p ON p.id=oi."productId" AND p.tenant_id=$1
                   LEFT JOIN "ProductVariant" v ON v.id=oi."variantId" AND v.tenant_id=$1
                   LEFT JOIN "Product" vp ON vp.id=v."productId" AND vp.tenant_id=$1
                   WHERE oi.tenant_id=$1 AND oi."orderId"=$2 ORDER BY oi.id ASC"#,
            )
            .bind(t)
            .bind(&id)
            .fetch_all(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            let items: Vec<Value> = items.into_iter().map(|r| r.0).collect();
            let normalized = code.trim().to_lowercase();
            let Some(item) = items.iter().find(|i| {
                i["variantSku"]
                    .as_str()
                    .map(|sku| sku.to_lowercase() == normalized)
                    .unwrap_or(false)
            }) else {
                return Ok(json!({"matched": false, "code": code}));
            };
            let counts: Vec<(Option<String>, String)> = sqlx::query_as(
                r#"SELECT "itemId", count(*)::text FROM "PackingEvent"
                   WHERE tenant_id=$1 AND "orderId"=$2
                   AND type='SCAN_VERIFIED'::"PackingEventType" GROUP BY "itemId""#,
            )
            .bind(t)
            .bind(&id)
            .fetch_all(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            let mut verified: HashMap<String, i64> = HashMap::new();
            for (item_id, n) in counts {
                if let Some(item_id) = item_id {
                    verified.insert(item_id, n.parse().unwrap_or(0));
                }
            }
            let item_id = item["id"].as_str().unwrap_or_default().to_string();
            let required = item["quantity"].as_i64().unwrap_or(0);
            let already = verified.get(&item_id).copied().unwrap_or(0);
            if already >= required {
                return Ok(json!({"matched": true, "alreadyComplete": true,
                    "itemId": item_id, "verifiedQty": already, "requiredQty": required}));
            }
            sqlx::query(
                r#"INSERT INTO "PackingEvent" AS pe
                   (tenant_id,id,"orderId","packerId",type,"itemId",sku,"createdAt")
                   VALUES ($1,$2,$3,$4,'SCAN_VERIFIED'::"PackingEventType",$5,$6,
                           (now() AT TIME ZONE 'UTC')) RETURNING pe.id"#,
            )
            .bind(t)
            .bind(Uuid::new_v4().to_string())
            .bind(&id)
            .bind(&packer)
            .bind(&item_id)
            .bind(&code)
            .execute(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            let next = already + 1;
            verified.insert(item_id.clone(), next);
            let all_verified = items.iter().all(|i| {
                let iid = i["id"].as_str().unwrap_or_default();
                verified.get(iid).copied().unwrap_or(0) >= i["quantity"].as_i64().unwrap_or(0)
            });
            let product_name = item["productName"]
                .as_str()
                .or_else(|| item["variantProductName"].as_str())
                .or_else(|| {
                    if item["isManual"].as_bool().unwrap_or(false) {
                        item["manualName"].as_str()
                    } else {
                        None
                    }
                })
                .unwrap_or("Unknown");
            Ok(json!({"matched": true, "itemId": item_id, "productName": product_name,
                "verifiedQty": next, "requiredQty": required, "allVerified": all_verified}))
        })
    })
    .await?;
    Ok(Json(out))
}

/// Shared markDone/markHold pre-checks + tx. `target` = Packed/Packing Hold.
/// GAP: Node delegates status change to OrdersService.updateStatus
/// (transition validation/timeline/stock hooks not in evidence);
/// here statusId+updatedAt update directly in the same tx.
#[allow(clippy::too_many_arguments)]
async fn mark(
    s: &PackingState,
    t: Uuid,
    id: String,
    packer: String,
    target: &'static str,
    target_missing: &'static str,
    event_type: &'static str,
    verification_mode: Option<String>,
    reason: Option<String>,
    notes: Option<String>,
) -> Result<Value, ApiError> {
    with_tenant(&s.db, t, TxOptions::default(), |conn| {
        Box::pin(async move {
            let lock: Option<(String,)> = sqlx::query_as(
                r#"SELECT "packerId" FROM "PackingLock" WHERE tenant_id=$1 AND "orderId"=$2 LIMIT 1"#,
            )
            .bind(t)
            .bind(&id)
            .fetch_optional(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            let (lock_packer,) =
                lock.ok_or_else(|| ApiError::bad("Order is not opened for packing"))?;
            if lock_packer != packer {
                return Err(ApiError::conflict("Order is locked by another packer"));
            }
            let st = repo::statuses(conn, t, &[target, "Confirmed", "Packing Hold"]).await?;
            let Some(target_id) = st.get(target).cloned() else {
                return Err(ApiError::not_found(target_missing));
            };
            let (Some(conf), Some(hold)) = (st.get("Confirmed"), st.get("Packing Hold")) else {
                return Err(ApiError::not_found("Required statuses not found"));
            };
            let allowed = [conf.clone(), hold.clone()];
            // assertStillPackable (trashedAt IS NULL) then scan gate (done only),
            // then FOR UPDATE re-check — Node order, one tx here.
            let cur: Option<(String,)> = sqlx::query_as(
                r#"SELECT "statusId" FROM "Order"
                   WHERE tenant_id=$1 AND id=$2 AND "trashedAt" IS NULL LIMIT 1"#,
            )
            .bind(t)
            .bind(&id)
            .fetch_optional(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            let (cur_status,) = cur.ok_or_else(|| ApiError::not_found("Order not found"))?;
            if !allowed.contains(&cur_status) {
                return Err(ApiError::bad(
                    "Order status changed since queue fetch. Please refresh and try again.",
                ));
            }
            if event_type == "PACKED" {
                let rows: Vec<(i64, i64, bool)> = sqlx::query_as(
                    r#"SELECT
                       (SELECT count(*)::int FROM "OrderItem" WHERE tenant_id=$1 AND "orderId"=$2),
                       (SELECT count(*)::int FROM "OrderItem" oi WHERE oi.tenant_id=$1
                          AND oi."orderId"=$2 AND COALESCE((SELECT count(*) FROM "PackingEvent" pe
                            WHERE pe.tenant_id=$1 AND pe."orderId"=$2
                            AND pe.type='SCAN_VERIFIED'::"PackingEventType"
                            AND pe."itemId"=oi.id),0) >= oi.quantity),
                       EXISTS(SELECT 1 FROM "PackingEvent" WHERE tenant_id=$1
                          AND "orderId"=$2 AND type='SCAN_VERIFIED'::"PackingEventType")"#,
                )
                .bind(t)
                .bind(&id)
                .fetch_all(&mut *conn)
                .await
                .map_err(repo::db_err)?;
                let (item_count, verified_count, has_events) = rows[0];
                let all_verified = item_count > 0 && verified_count >= item_count;
                if has_events && !all_verified {
                    return Err(ApiError::bad("Not all items scanned"));
                }
            }
            let locked: Option<(String,)> = sqlx::query_as(
                r#"SELECT "statusId" FROM "Order" WHERE tenant_id=$1 AND id=$2 FOR UPDATE"#,
            )
            .bind(t)
            .bind(&id)
            .fetch_optional(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            let (locked_status,) =
                locked.ok_or_else(|| ApiError::not_found("Order not found"))?;
            if !allowed.contains(&locked_status) {
                return Err(ApiError::bad(
                    "Order status changed since queue fetch. Please refresh and try again.",
                ));
            }
            sqlx::query(
                r#"UPDATE "Order" SET "statusId"=$3,
                   "officeNotes"=CASE WHEN $4::text IS NULL THEN "officeNotes" ELSE $4 END,
                   "updatedAt"=(now() AT TIME ZONE 'UTC')
                   WHERE tenant_id=$1 AND id=$2"#,
            )
            .bind(t)
            .bind(&id)
            .bind(&target_id)
            .bind(if event_type == "HELD" { notes.as_deref().filter(|n| !n.is_empty()) } else { None })
            .execute(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            sqlx::query(
                r#"INSERT INTO "PackingEvent" AS pe
                   (tenant_id,id,"orderId","packerId",type,reason,notes,"verificationMode","createdAt")
                   VALUES ($1,$2,$3,$4,$5::"PackingEventType",$6,$7,$8,
                           (now() AT TIME ZONE 'UTC')) RETURNING pe.id"#,
            )
            .bind(t)
            .bind(Uuid::new_v4().to_string())
            .bind(&id)
            .bind(&packer)
            .bind(event_type)
            .bind(&reason)
            .bind(&notes)
            .bind(&verification_mode)
            .execute(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            sqlx::query(
                r#"DELETE FROM "PackingLock" WHERE tenant_id=$1 AND "orderId"=$2"#,
            )
            .bind(t)
            .bind(&id)
            .execute(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            Ok::<_, ApiError>(json!({"success": true, "orderId": id}))
        })
    })
    .await
}

pub async fn mark_done(
    State(s): State<PackingState>,
    ctx: Option<Extension<TenantContext>>,
    user: Option<Extension<AuthUser>>,
    Path(id): Path<String>,
    Json(d): Json<DoneBody>,
) -> HandlerResult {
    let mode = d.verification_mode.unwrap_or_default();
    if !VERIFICATION_MODES.contains(&mode.as_str()) {
        return Err(ApiError::bad(
            "verificationMode must be one of the following values: strict_scan, manual_allowed",
        ));
    }
    let (packer, _) = actor(&user);
    let out = mark(
        &s,
        tenant(&ctx)?,
        id,
        packer,
        "Packed",
        "Packed status not found",
        "PACKED",
        Some(mode),
        None,
        None,
    )
    .await?;
    Ok(Json(out))
}

pub async fn mark_hold(
    State(s): State<PackingState>,
    ctx: Option<Extension<TenantContext>>,
    user: Option<Extension<AuthUser>>,
    Path(id): Path<String>,
    Json(d): Json<HoldBody>,
) -> HandlerResult {
    let reason = d.reason.unwrap_or_default();
    if !HOLD_REASONS.contains(&reason.as_str()) {
        return Err(ApiError::bad(format!(
            "reason must be one of the following values: {}",
            HOLD_REASONS.join(", ")
        )));
    }
    let notes = d.notes.clone();
    let (packer, _) = actor(&user);
    let mut out = mark(
        &s,
        tenant(&ctx)?,
        id,
        packer,
        "Packing Hold",
        "Packing Hold status not found",
        "HELD",
        None,
        Some(reason.clone()),
        notes.clone(),
    )
    .await?;
    if let Some(o) = out.as_object_mut() {
        o.insert("reason".into(), json!(reason));
        o.insert("notes".into(), json!(notes));
    }
    Ok(Json(out))
}

pub async fn release_lock(
    State(s): State<PackingState>,
    ctx: Option<Extension<TenantContext>>,
    user: Option<Extension<AuthUser>>,
    Path(id): Path<String>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    let (packer, _) = actor(&user);
    let (id2, packer2) = (id.clone(), packer.clone());
    let released = with_tenant(&s.db, t, TxOptions::default(), |conn| {
        Box::pin(async move {
            let lock: Option<(String,)> = sqlx::query_as(
                r#"SELECT "packerId" FROM "PackingLock" WHERE tenant_id=$1 AND "orderId"=$2 LIMIT 1"#,
            )
            .bind(t)
            .bind(&id2)
            .fetch_optional(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            let Some((lock_packer,)) = lock else {
                return Ok::<_, ApiError>(false);
            };
            if lock_packer != packer2 {
                return Err(ApiError::conflict(
                    "Cannot release lock held by another packer",
                ));
            }
            sqlx::query(
                r#"DELETE FROM "PackingLock" AS pl WHERE pl.tenant_id=$1 AND pl."orderId"=$2 RETURNING pl.id"#,
            )
            .bind(t)
            .bind(&id2)
            .execute(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            Ok(true)
        })
    })
    .await?;
    if released {
        record_event_best_effort(&s, t, &id, &packer, "LOCK_RELEASED").await;
    }
    Ok(Json(json!({"success": true})))
}

pub async fn locks(
    State(s): State<PackingState>,
    ctx: Option<Extension<TenantContext>>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    let out = with_tenant(&s.db, t, ro(), |conn| {
        Box::pin(async move {
            let rows: Vec<(Value,)> = sqlx::query_as(
                r#"SELECT jsonb_build_object('id',pl.id,'orderId',pl."orderId",
                     'displayId',o."displayId",
                     'packerName',u."firstName" || ' ' || u."lastName",
                     'startedAt',(pl."startedAt" AT TIME ZONE 'UTC'),
                     'expiresAt',(pl."expiresAt" AT TIME ZONE 'UTC'),
                     'isExpired',CASE WHEN pl."expiresAt" IS NULL THEN false
                       ELSE (now() AT TIME ZONE 'UTC') > pl."expiresAt" END) AS j
                   FROM "PackingLock" pl
                   JOIN "Order" o ON o.id=pl."orderId" AND o.tenant_id=$1
                   JOIN "User" u ON u.id=pl."packerId" AND u.tenant_id=$1
                   WHERE pl.tenant_id=$1 ORDER BY pl."startedAt" ASC, pl.id ASC"#,
            )
            .bind(t)
            .fetch_all(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            Ok::<_, ApiError>(Value::Array(rows.into_iter().map(|r| r.0).collect()))
        })
    })
    .await?;
    Ok(Json(out))
}

pub async fn stats(
    State(s): State<PackingState>,
    ctx: Option<Extension<TenantContext>>,
    user: Option<Extension<AuthUser>>,
    Query(q): Query<StatsQuery>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    let (uid, role) = actor(&user);
    let packer: Option<String> = if q.all.as_deref().is_some_and(|a| !a.is_empty())
        && (role == "admin" || role == "superadmin")
    {
        None
    } else {
        Some(uid)
    };
    let out = with_tenant(&s.db, t, ro(), |conn| {
        Box::pin(async move {
            let st = repo::statuses(conn, t, &["Packed", "Packing Hold", "Confirmed"]).await?;
            let (Some(packed), Some(hold), Some(conf)) = (
                st.get("Packed"),
                st.get("Packing Hold"),
                st.get("Confirmed"),
            ) else {
                return Err(ApiError::not_found("Required order status not found"));
            };
            // startOfDhakaDay() as wall-UTC timestamp bound.
            let row: (i32, i32, i32) = sqlx::query_as(
                r#"SELECT
                   count(*) FILTER (WHERE o."statusId"=$2 AND o."updatedAt" >=
                     ((date_trunc('day', now() AT TIME ZONE 'Asia/Dhaka')
                       AT TIME ZONE 'Asia/Dhaka') AT TIME ZONE 'UTC'))::int,
                   count(*) FILTER (WHERE o."statusId"=$3 AND o."updatedAt" >=
                     ((date_trunc('day', now() AT TIME ZONE 'Asia/Dhaka')
                       AT TIME ZONE 'Asia/Dhaka') AT TIME ZONE 'UTC'))::int,
                   count(*) FILTER (WHERE o."statusId"=$4)::int
                   FROM "Order" o WHERE o.tenant_id=$1 AND o."trashedAt" IS NULL
                   AND ($5::text IS NULL OR o."assignedToId"=$5
                        OR EXISTS (SELECT 1 FROM "PackingEvent" pe
                                   WHERE pe.tenant_id=$1 AND pe."orderId"=o.id
                                     AND pe."packerId"=$5
                                     AND pe.type::text IN ('HELD','PACKED')))"#,
            )
            .bind(t)
            .bind(packed)
            .bind(hold)
            .bind(conf)
            .bind(&packer)
            .fetch_one(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            Ok::<_, ApiError>(json!({"packed": row.0, "held": row.1, "pending": row.2}))
        })
    })
    .await?;
    Ok(Json(out))
}

pub async fn check(
    State(s): State<PackingState>,
    ctx: Option<Extension<TenantContext>>,
    Path(code): Path<String>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    let out = with_tenant(&s.db, t, ro(), |conn| {
        Box::pin(async move {
            let row: Option<(String, String, String)> = sqlx::query_as(
                r#"SELECT o.id, o."displayId", os.name FROM "Order" o
                   JOIN "OrderStatus" os ON os.id=o."statusId" AND os.tenant_id=$1
                   WHERE o.tenant_id=$1 AND o."trashedAt" IS NULL
                   AND (o.id=$2 OR o."displayId" ILIKE $3 ESCAPE '\')
                   ORDER BY (o.id=$2) DESC, o.id ASC LIMIT 1"#,
            )
            .bind(t)
            .bind(&code)
            .bind(repo::escape_like(&code))
            .fetch_optional(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            Ok::<_, ApiError>(match row {
                None => json!({"exists": false}),
                Some((id, display_id, status)) => {
                    json!({"exists": true, "id": id, "displayId": display_id, "status": status})
                }
            })
        })
    })
    .await?;
    Ok(Json(out))
}

pub async fn history(
    State(s): State<PackingState>,
    ctx: Option<Extension<TenantContext>>,
    user: Option<Extension<AuthUser>>,
    Query(q): Query<HistoryQuery>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    let (uid, role) = actor(&user);
    let packer: Option<String> = if role == "packing_assistant" || role == "employee" {
        Some(uid.clone())
    } else if q.packer_id.as_deref() == Some("me") {
        Some(uid)
    } else {
        q.packer_id.clone()
    };
    let out = with_tenant(&s.db, t, ro(), |conn| {
        Box::pin(async move {
            let st = repo::statuses(conn, t, &["Packed", "Packing Hold"]).await?;
            let (Some(packed), Some(hold)) = (st.get("Packed"), st.get("Packing Hold")) else {
                return Err(ApiError::not_found("Required order status not found"));
            };
            let ids = vec![packed.clone(), hold.clone()];
            let rows: Vec<(Value,)> = sqlx::query_as(
                r#"SELECT jsonb_build_object('id',o.id,'displayId',o."displayId",
                     'assignedToId',o."assignedToId",
                     'statusName',os.name,'statusColor',os.color,
                     'packerName',CASE WHEN u."firstName" IS NULL THEN 'N/A'
                       ELSE u."firstName" || ' ' || u."lastName" END,
                     'updatedAt',(o."updatedAt" AT TIME ZONE 'UTC')) AS j
                   FROM "Order" o
                   JOIN "OrderStatus" os ON os.id=o."statusId" AND os.tenant_id=$1
                   LEFT JOIN "User" u ON u.id=o."assignedToId" AND u.tenant_id=$1
                   WHERE o.tenant_id=$1 AND o."trashedAt" IS NULL
                   AND o."statusId"=ANY($2::text[])
                   AND o."updatedAt" >=
                     ((date_trunc('day', now() AT TIME ZONE 'Asia/Dhaka')
                       AT TIME ZONE 'Asia/Dhaka') AT TIME ZONE 'UTC')
                   ORDER BY o."updatedAt" DESC, o.id ASC LIMIT 50"#,
            )
            .bind(t)
            .bind(&ids)
            .fetch_all(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            let orders: Vec<Value> = rows.into_iter().map(|r| r.0).collect();
            let visible: Vec<Value> = if let Some(packer_id) = &packer {
                let order_ids: Vec<String> = orders
                    .iter()
                    .filter_map(|o| o["id"].as_str().map(str::to_string))
                    .collect();
                let mut latest: HashMap<String, String> = HashMap::new();
                if !order_ids.is_empty() {
                    let events: Vec<(String, String)> = sqlx::query_as(
                        r#"SELECT "orderId", "packerId" FROM "PackingEvent"
                           WHERE tenant_id=$1 AND "orderId"=ANY($2::text[])
                           AND type::text=ANY($3::text[])
                           ORDER BY "createdAt" DESC, id DESC"#,
                    )
                    .bind(t)
                    .bind(&order_ids)
                    .bind(vec!["HELD".to_string(), "PACKED".to_string()])
                    .fetch_all(&mut *conn)
                    .await
                    .map_err(repo::db_err)?;
                    for (oid, pid) in events {
                        latest.entry(oid).or_insert(pid);
                    }
                }
                orders
                    .into_iter()
                    .filter(|o| {
                        o["assignedToId"].as_str() == Some(packer_id.as_str())
                            || o["id"]
                                .as_str()
                                .and_then(|id| latest.get(id))
                                .map(|p| p == packer_id)
                                .unwrap_or(false)
                    })
                    .collect()
            } else {
                orders
            };
            let mapped: Vec<Value> = visible
                .into_iter()
                .map(|o| {
                    json!({"id": o["id"].clone(), "displayId": o["displayId"].clone(),
                        "statusName": o["statusName"].clone(),
                        "statusColor": o["statusColor"].clone(),
                        "packerName": o["packerName"].clone(),
                        "updatedAt": o["updatedAt"].clone()})
                })
                .collect();
            Ok::<_, ApiError>(Value::Array(mapped))
        })
    })
    .await?;
    Ok(Json(out))
}
