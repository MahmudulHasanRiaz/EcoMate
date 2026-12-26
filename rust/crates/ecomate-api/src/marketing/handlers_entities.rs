//! Marketing entity/funding handlers (split from handlers.rs).

use axum::Json;
use axum::extract::{Extension, Path, Query, State};
use ecomate_db::with_tenant;
use ecomate_domain::marketing::entity_level;
use serde_json::{Value, json};
use uuid::Uuid;

use super::dto::{ApiError, AssignProducts, AssignSingle, HandlerResult, PageQuery};
use super::handlers::{MarketingState, ro, rw, tenant, uuid};
use super::repo;
use crate::tenant_middleware::TenantContext;

/// Entity product assignments list (level from path segment fn).
pub async fn list_assignments(
    State(s): State<MarketingState>,
    ctx: Option<Extension<TenantContext>>,
    Path(id): Path<String>,
    level: &'static str,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    let id = uuid(&id)?;
    let (table, fk, _, _, not_found) =
        entity_level(level).ok_or_else(|| ApiError::bad("Invalid level"))?;
    let rows = with_tenant(&s.db, t, ro(), |conn| {
        Box::pin(async move {
            if repo::one(conn, t, table, id).await?.is_none() {
                return Err(ApiError::not_found_msg(not_found));
            }
            let sql = format!(
                r#"SELECT (to_jsonb(a) || jsonb_build_object(
            'productName', p.name)) AS j
            FROM "MarketingProductAssignment" a
            LEFT JOIN "Product" p ON p.id=a."productId" AND p.tenant_id=$1::uuid
            WHERE a.tenant_id=$1::uuid AND a."{fk}"=$2 ORDER BY a."createdAt""#
            );
            let rows: Vec<(Value,)> = sqlx::query_as(sqlx::AssertSqlSafe(sql.as_str()))
                .bind(t)
                .bind(id)
                .fetch_all(&mut *conn)
                .await
                .map_err(repo::db_err)?;
            Ok(rows.into_iter().map(|r| r.0).collect::<Vec<_>>())
        })
    })
    .await?;
    Ok(Json(Value::Array(rows)))
}

/// Assign products (manual, dedupe, replace-add semantics: insert missing).
pub async fn assign_products(
    State(s): State<MarketingState>,
    ctx: Option<Extension<TenantContext>>,
    Path(id): Path<String>,
    level: &'static str,
    Json(dto): Json<AssignProducts>,
) -> HandlerResult {
    if dto.product_ids.is_empty() || dto.product_ids.len() > 100 {
        return Err(ApiError::bad("productIds must contain 1-100 items"));
    }
    let t = tenant(&ctx)?;
    let id = uuid(&id)?;
    let mut ids: Vec<Uuid> = Vec::new();
    for p in &dto.product_ids {
        let u = uuid(p)?;
        if !ids.contains(&u) {
            ids.push(u);
        }
    }
    let (table, fk, _, _, not_found) =
        entity_level(level).ok_or_else(|| ApiError::bad("Invalid level"))?;
    with_tenant(&s.db, t, rw(), |conn| {
        Box::pin(async move {
            if repo::one(conn, t, table, id).await?.is_none() {
                return Err(ApiError::not_found_msg(not_found));
            }
            for pid in &ids {
                let sql = format!(
                    r#"INSERT INTO "MarketingProductAssignment"
                (id, tenant_id, "{fk}", "productId", source, "createdAt", "updatedAt")
                SELECT gen_random_uuid(), $1::uuid, $2, $3, 'manual', now(), now()
                WHERE NOT EXISTS (SELECT 1 FROM "MarketingProductAssignment"
                    WHERE tenant_id=$1::uuid AND "{fk}"=$2 AND "productId"=$3)"#
                );
                sqlx::query(sqlx::AssertSqlSafe(sql.as_str()))
                    .bind(t)
                    .bind(id)
                    .bind(pid)
                    .execute(&mut *conn)
                    .await
                    .map_err(repo::db_err)?;
            }
            Ok::<_, ApiError>(())
        })
    })
    .await?;
    list_assignments(State(s), ctx, Path(id.to_string()), level).await
}

/// Unassign one product.
pub async fn unassign_product(
    State(s): State<MarketingState>,
    ctx: Option<Extension<TenantContext>>,
    Path((id, product_id)): Path<(String, String)>,
    level: &'static str,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    let id = uuid(&id)?;
    let pid = uuid(&product_id)?;
    let (_, fk, _, _, _) = entity_level(level).ok_or_else(|| ApiError::bad("Invalid level"))?;
    with_tenant(&s.db, t, rw(), |conn| {
        Box::pin(async move {
            let sql = format!(
                r#"DELETE FROM "MarketingProductAssignment"
            WHERE tenant_id=$1::uuid AND "{fk}"=$2 AND "productId"=$3"#
            );
            sqlx::query(sqlx::AssertSqlSafe(sql.as_str()))
                .bind(t)
                .bind(id)
                .bind(pid)
                .execute(&mut *conn)
                .await
                .map_err(repo::db_err)?;
            Ok::<_, ApiError>(())
        })
    })
    .await?;
    Ok(Json(json!({"success": true})))
}

/// Singular assignment replace (null clears).
pub async fn set_single_product(
    State(s): State<MarketingState>,
    ctx: Option<Extension<TenantContext>>,
    Path(id): Path<String>,
    level: &'static str,
    Json(dto): Json<AssignSingle>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    let id = uuid(&id)?;
    let pid = dto.product_id.as_deref().map(uuid).transpose()?;
    let (table, fk, _, _, not_found) =
        entity_level(level).ok_or_else(|| ApiError::bad("Invalid level"))?;
    with_tenant(&s.db, t, rw(), |conn| {
        Box::pin(async move {
            if repo::one(conn, t, table, id).await?.is_none() {
                return Err(ApiError::not_found_msg(not_found));
            }
            let del = format!(
                r#"DELETE FROM "MarketingProductAssignment"
            WHERE tenant_id=$1::uuid AND "{fk}"=$2"#
            );
            sqlx::query(sqlx::AssertSqlSafe(del.as_str()))
                .bind(t)
                .bind(id)
                .execute(&mut *conn)
                .await
                .map_err(repo::db_err)?;
            if let Some(pid) = pid {
                let ins = format!(
                    r#"INSERT INTO "MarketingProductAssignment"
                (id, tenant_id, "{fk}", "productId", source, "createdAt", "updatedAt")
                VALUES (gen_random_uuid(), $1::uuid, $2, $3, 'manual', now(), now())"#
                );
                sqlx::query(sqlx::AssertSqlSafe(ins.as_str()))
                    .bind(t)
                    .bind(id)
                    .bind(pid)
                    .execute(&mut *conn)
                    .await
                    .map_err(repo::db_err)?;
            }
            Ok::<_, ApiError>(())
        })
    })
    .await?;
    let rows = list_assignments(State(s), ctx, Path(id.to_string()), level)
        .await?
        .0;
    let arr = rows.as_array().cloned().unwrap_or_default();
    let first = arr.first().cloned();
    Ok(Json(json!({
        "assignedProduct": first.as_ref().map(|f| json!({
            "id": f.get("productId"), "name": f.get("productName")})),
        "assignmentSource": first.as_ref().and_then(|f| f.get("source").cloned()),
        "assignedProducts": arr.iter().map(|r| json!({
            "id": r.get("productId"), "name": r.get("productName"),
            "source": r.get("source")})).collect::<Vec<_>>(),
    })))
}

/// GET /api/marketing/spend?level=
pub async fn spend(
    State(s): State<MarketingState>,
    ctx: Option<Extension<TenantContext>>,
    Query(q): Query<PageQuery>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    let level = q.level.as_deref().unwrap_or("campaign");
    let (table, fk, insight, ifk, _) =
        entity_level(level).ok_or_else(|| ApiError::bad("Invalid level"))?;
    let from = q.from_date.clone();
    let to = q.to_date.clone();
    let rows = with_tenant(&s.db, t, ro(), |conn| {
        Box::pin(async move {
            let sql = format!(
                r#"SELECT jsonb_build_object(
            'entityId', i."{ifk}", 'name', e.name,
            'spend', COALESCE(sum(i.spend),0), 'impressions', COALESCE(sum(i.impressions),0),
            'clicks', COALESCE(sum(i.clicks),0), 'purchases', COALESCE(sum(i.purchases),0),
            'purchaseValue', COALESCE(sum(i."purchaseValue"),0), 'products', '[]'::jsonb) AS j
            FROM "{insight}" i
            LEFT JOIN "{table}" e ON e.id=i."{ifk}" AND e.tenant_id=$1::uuid
            WHERE i.tenant_id=$1::uuid
              AND ($2::text IS NULL OR i.date >= $2::date)
              AND ($3::text IS NULL OR i.date <= $3::date)
            GROUP BY i."{ifk}", e.name ORDER BY sum(i.spend) DESC, i."{ifk}""#
            );
            let _ = fk;
            let rows: Vec<(Value,)> = sqlx::query_as(sqlx::AssertSqlSafe(sql.as_str()))
                .bind(t)
                .bind(from.as_deref())
                .bind(to.as_deref())
                .fetch_all(&mut *conn)
                .await
                .map_err(repo::db_err)?;
            Ok::<_, ApiError>(rows.into_iter().map(|r| r.0).collect::<Vec<_>>())
        })
    })
    .await?;
    let total: f64 = rows
        .iter()
        .filter_map(|r| r.get("spend").and_then(Value::as_f64))
        .sum();
    Ok(Json(
        json!({"level": level, "fromDate": q.from_date, "toDate": q.to_date,
                   "rows": rows, "totalSpend": total}),
    ))
}

/// GET snapshots/products (daily product cost rows in range).
pub async fn snapshot_products(
    State(s): State<MarketingState>,
    ctx: Option<Extension<TenantContext>>,
    Query(q): Query<PageQuery>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    let from = q.from_date.clone();
    let to = q.to_date.clone();
    let rows = with_tenant(&s.db, t, ro(), |conn| {
        Box::pin(async move {
            let rows: Vec<(Value,)> = sqlx::query_as(
                r#"SELECT row_to_json(d) AS j
            FROM "MarketingDailyProductCost" d WHERE d.tenant_id=$1::uuid
              AND ($2::text IS NULL OR d.date >= $2::date)
              AND ($3::text IS NULL OR d.date <= $3::date)
            ORDER BY d.date, d."productId""#,
            )
            .bind(t)
            .bind(from.as_deref())
            .bind(to.as_deref())
            .fetch_all(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            Ok::<_, ApiError>(rows.into_iter().map(|r| r.0).collect::<Vec<_>>())
        })
    })
    .await?;
    Ok(Json(Value::Array(rows)))
}

/// Funding confirm/archive/remove (status legs; post/consume = money 501).
pub async fn funding_status(
    State(s): State<MarketingState>,
    ctx: Option<Extension<TenantContext>>,
    Path(id): Path<String>,
    action: &'static str,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    let id = uuid(&id)?;
    let row = with_tenant(&s.db, t, rw(), |conn| {
        Box::pin(async move {
            let cur = repo::one(conn, t, "MarketingFundingEntry", id)
                .await?
                .ok_or_else(|| ApiError::not_found_msg("Funding entry not found"))?;
            let status = cur.get("status").and_then(Value::as_str).unwrap_or("");
            match action {
                "confirm" => {
                    if status != "draft" {
                        return Err(ApiError::conflict(format!(
                            "Cannot confirm entry in status \"{status}\""
                        )));
                    }
                    repo::exec(
                        conn,
                        r#"UPDATE "MarketingFundingEntry" SET status='confirmed',
                    "updatedAt"=now() WHERE tenant_id=$1::uuid AND id::text=$2"#,
                        t,
                        id,
                    )
                    .await?;
                }
                "archive" => {
                    repo::exec(
                        conn,
                        r#"UPDATE "MarketingFundingEntry" SET status='archived',
                    "updatedAt"=now() WHERE tenant_id=$1::uuid AND id::text=$2"#,
                        t,
                        id,
                    )
                    .await?;
                }
                _ => {
                    repo::exec(
                        conn,
                        r#"DELETE FROM "MarketingFundingEntry"
                    WHERE tenant_id=$1::uuid AND id::text=$2"#,
                        t,
                        id,
                    )
                    .await?;
                    return Ok(json!({"success": true}));
                }
            }
            repo::audit(
                conn,
                t,
                &format!("funding.{action}"),
                "funding",
                id,
                json!({}),
            )
            .await?;
            let row = repo::one(conn, t, "MarketingFundingEntry", id).await?;
            Ok(row.unwrap_or_else(|| json!({"success": true})))
        })
    })
    .await?;
    Ok(Json(row))
}
