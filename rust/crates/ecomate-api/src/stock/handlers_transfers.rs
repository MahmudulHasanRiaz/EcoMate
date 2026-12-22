//! GET transfers (history rollup) + transfer-requests list.
use super::dto::*;
use super::handlers::{StockState, clamp_page, clamp_per, ro, tenant};
use super::repo;
use crate::tenant_middleware::TenantContext;
use axum::Json;
use axum::extract::{Extension, Query, State};
use ecomate_db::with_tenant;
use serde_json::{Value, json};
use std::collections::HashMap;

pub async fn transfers(
    State(s): State<StockState>,
    ctx: Option<Extension<TenantContext>>,
    Query(q): Query<PageQuery>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    let (page, per) = (clamp_page(&q.page), clamp_per(&q.per_page, 20));
    if let Some(st) = q.status.as_deref()
        && !["completed", "transit", "partial", "requested", "failed"].contains(&st)
    {
        return Err(ApiError::bad(format!(
            "Unknown transfer status filter: '{st}'"
        )));
    }
    let requested = q.status.as_deref() == Some("requested");
    let mut req_rep = vec!["FULFILLED", "APPROVAL_FAILED"];
    let mut executed = vec!["IN_PROGRESS", "COMPLETED", "PARTIAL"];
    if requested {
        req_rep.push("REQUESTED");
        executed.push("REQUESTED");
    }
    let status_cond = match q.status.as_deref() {
        Some("completed") => {
            "AND (t.status='FULFILLED' OR (t.status='COMPLETED' \
             AND t.\"idempotencyKey\" NOT LIKE 'APPROVE\\_%'))"
        }
        Some("transit") => {
            "AND (t.status='IN_PROGRESS' AND t.\"idempotencyKey\" NOT LIKE 'APPROVE\\_%')"
        }
        Some("partial") => {
            "AND ((t.\"idempotencyKey\" LIKE 'POS\\_TRF\\_%' AND t.status='APPROVAL_FAILED') \
             OR (t.status='PARTIAL' AND t.\"idempotencyKey\" NOT LIKE 'APPROVE\\_%'))"
        }
        Some("requested") => "AND t.status='REQUESTED'",
        Some("failed") => "AND t.status='APPROVAL_FAILED'",
        _ => "",
    };
    let search = q
        .search
        .as_deref()
        .map(str::trim)
        .filter(|x| !x.is_empty())
        .map(|x| format!("%{}%", repo::escape_like(x)));
    let out = with_tenant(&s.db, t, ro(), |conn| {
        Box::pin(async move {
            let sql = format!(
                r#"SELECT jsonb_build_object('id',t.id,'idempotencyKey',t."idempotencyKey",
                    'sourceWarehouseId',t."sourceWarehouseId",'destWarehouseId',t."destWarehouseId",
                    'status',t.status,'notes',t.notes,'performedBy',t."performedBy",
                    'requestedBy',t."requestedBy",
                    'createdAt',to_char(t."createdAt",'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
                    'completedAt',CASE WHEN t."completedAt" IS NULL THEN NULL
                      ELSE to_char(t."completedAt",'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') END,
                    'sourceWarehouse',jsonb_build_object('id',sw.id,'name',sw.name,'type',sw.type::text),
                    'destWarehouse',jsonb_build_object('id',dw.id,'name',dw.name,'type',dw.type::text)
                   ) AS j, count(*) OVER() AS total
                   FROM "StockTransfer" t
                   JOIN "Warehouse" sw ON sw.id=t."sourceWarehouseId" AND sw.tenant_id=$1::uuid
                   JOIN "Warehouse" dw ON dw.id=t."destWarehouseId" AND dw.tenant_id=$1::uuid
                   WHERE t.tenant_id=$1::uuid
                     AND ((t."idempotencyKey" LIKE 'POS\_TRF\_%' AND t.status=ANY($2::text[]))
                       OR (t."idempotencyKey" NOT LIKE 'APPROVE\_%' AND t.status=ANY($3::text[])))
                     {status_cond}
                     AND ($4::text IS NULL OR t.id ILIKE $4 ESCAPE '\'
                          OR t."idempotencyKey" ILIKE $4 ESCAPE '\' OR t.notes ILIKE $4 ESCAPE '\'
                          OR sw.name ILIKE $4 ESCAPE '\' OR dw.name ILIKE $4 ESCAPE '\'
                          OR EXISTS (SELECT 1 FROM "StockTransferItem" sti
                            JOIN "Product" pr ON pr.id=sti."productId" AND pr.tenant_id=$1::uuid
                            WHERE sti.tenant_id=$1::uuid AND sti."transferId"=t.id
                              AND pr.name ILIKE $4 ESCAPE '\'))
                   ORDER BY t."createdAt" DESC, t.id DESC LIMIT $5 OFFSET $6"#
            );
            let rows: Vec<(Value, i64)> = sqlx::query_as(sqlx::AssertSqlSafe(sql.as_str()))
                .bind(t)
                .bind(&req_rep)
                .bind(&executed)
                .bind(&search)
                .bind(per)
                .bind((page - 1) * per)
                .fetch_all(&mut *conn)
                .await
                .map_err(repo::db_err)?;
            let total = rows.first().map(|r| r.1).unwrap_or(0);
            let headers: Vec<Value> = rows.into_iter().map(|r| r.0).collect();
            let ids: Vec<String> = headers
                .iter()
                .filter_map(|h| h["id"].as_str().map(str::to_string))
                .collect();
            // Items per header.
            let mut items_by: HashMap<String, Vec<Value>> = HashMap::new();
            if !ids.is_empty() {
                let items: Vec<(Value,)> = sqlx::query_as(
                    r#"SELECT jsonb_build_object('transferId',sti."transferId",
                        'productId',sti."productId",'productName',COALESCE(pr.name,'—'),
                        'productSku',pr.sku,'variantId',sti."variantId",
                        'variantSku',pv.sku,'quantity',sti.quantity)
                       FROM "StockTransferItem" sti
                       LEFT JOIN "Product" pr ON pr.id=sti."productId" AND pr.tenant_id=$1::uuid
                       LEFT JOIN "ProductVariant" pv ON pv.id=sti."variantId" AND pv.tenant_id=$1::uuid
                       WHERE sti.tenant_id=$1::uuid AND sti."transferId"=ANY($2::text[])
                       ORDER BY sti.id ASC"#,
                )
                .bind(t)
                .bind(&ids)
                .fetch_all(&mut *conn)
                .await
                .map_err(repo::db_err)?;
                let vids: Vec<String> = items
                    .iter()
                    .filter_map(|i| i.0["variantId"].as_str().map(str::to_string))
                    .collect();
                let attrs = repo::variant_attrs(conn, t, &vids).await?;
                for (mut it,) in items {
                    let label = it["variantId"]
                        .as_str()
                        .and_then(|id| repo::variant_label(attrs.get(id)));
                    let tid = it["transferId"].as_str().unwrap_or_default().to_string();
                    if let Some(o) = it.as_object_mut() {
                        o.remove("transferId");
                        o.insert("variantLabel".into(), json!(label));
                    }
                    items_by.entry(tid).or_default().push(it);
                }
            }
            // APPROVE_ children of POS requests.
            let request_ids: Vec<String> = headers
                .iter()
                .filter(|h| {
                    h["idempotencyKey"]
                        .as_str()
                        .is_some_and(|k| k.starts_with("POS_TRF_"))
                })
                .filter_map(|h| h["id"].as_str().map(str::to_string))
                .collect();
            let mut children: Vec<(String, String)> = Vec::new();
            if !request_ids.is_empty() {
                let pats: Vec<String> = request_ids
                    .iter()
                    .map(|id| format!("APPROVE_{}_%", repo::escape_like(id)))
                    .collect();
                children = sqlx::query_as(
                    r#"SELECT id,"idempotencyKey" FROM "StockTransfer"
                       WHERE tenant_id=$1::uuid AND "idempotencyKey" LIKE ANY($2::text[])"#,
                )
                .bind(t)
                .bind(&pats)
                .fetch_all(&mut *conn)
                .await
                .map_err(repo::db_err)?;
            }
            // Ledger legs for headers + children.
            let mut header_ids = ids.clone();
            header_ids.extend(children.iter().map(|c| c.0.clone()));
            let wh_ids: Vec<String> = headers
                .iter()
                .flat_map(|h| {
                    [
                        h["sourceWarehouseId"].as_str().unwrap_or_default().to_string(),
                        h["destWarehouseId"].as_str().unwrap_or_default().to_string(),
                    ]
                })
                .collect();
            let mut legs: Vec<Value> = Vec::new();
            if !header_ids.is_empty() {
                let pats: Vec<String> = header_ids
                    .iter()
                    .map(|id| format!("%{}%", repo::escape_like(id)))
                    .collect();
                let leg_rows: Vec<(Value,)> = sqlx::query_as(
                    r#"SELECT jsonb_build_object('ledgerId',l.id,'direction',l.direction::text,
                        'quantity',l.quantity,'stockBefore',l."stockBefore",'stockAfter',l."stockAfter",
                        'productId',l."productId",'productName',COALESCE(pr.name,'—'),
                        'productSku',pr.sku,'variantId',l."variantId",'variantSku',pv.sku,
                        'warehouse',CASE WHEN w.id IS NULL THEN NULL
                          ELSE jsonb_build_object('id',w.id,'name',w.name) END,
                        'performedBy',COALESCE(NULLIF(l."performedBy",''),'System'),
                        'performedAt',to_char(l."createdAt",'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
                        'reason',l.reason)
                       FROM "PhysicalInventoryLedger" l
                       LEFT JOIN "Warehouse" w ON w.id=l."warehouseId" AND w.tenant_id=$1::uuid
                       LEFT JOIN "Product" pr ON pr.id=l."productId" AND pr.tenant_id=$1::uuid
                       LEFT JOIN "ProductVariant" pv ON pv.id=l."variantId" AND pv.tenant_id=$1::uuid
                       WHERE l.tenant_id=$1::uuid AND l.reason LIKE ANY($2::text[])
                         AND l.type IN ('transfer','TRANSFER','TRANSFER_IN','TRANSFER_OUT')
                         AND l."warehouseId"=ANY($3::text[])
                       ORDER BY l."createdAt" ASC, l.id ASC"#,
                )
                .bind(t)
                .bind(&pats)
                .bind(&wh_ids)
                .fetch_all(&mut *conn)
                .await
                .map_err(repo::db_err)?;
                let vids: Vec<String> = leg_rows
                    .iter()
                    .filter_map(|l| l.0["variantId"].as_str().map(str::to_string))
                    .collect();
                let attrs = repo::variant_attrs(conn, t, &vids).await?;
                legs = leg_rows
                    .into_iter()
                    .map(|(mut l,)| {
                        let label = l["variantId"]
                            .as_str()
                            .and_then(|id| repo::variant_label(attrs.get(id)));
                        if let Some(o) = l.as_object_mut() {
                            o.insert("variantLabel".into(), json!(label));
                        }
                        l
                    })
                    .collect();
            }
            let data: Vec<Value> = headers
                .iter()
                .map(|h| {
                    let id = h["id"].as_str().unwrap_or_default();
                    let is_req = h["idempotencyKey"]
                        .as_str()
                        .is_some_and(|k| k.starts_with("POS_TRF_"));
                    let mut my_ids = vec![id.to_string()];
                    if is_req {
                        my_ids.extend(
                            children
                                .iter()
                                .filter(|c| c.1.starts_with(&format!("APPROVE_{id}_")))
                                .map(|c| c.0.clone()),
                        );
                    }
                    let row_legs: Vec<&Value> = legs
                        .iter()
                        .filter(|l| {
                            l["reason"]
                                .as_str()
                                .is_some_and(|r| my_ids.iter().any(|i| r.contains(i.as_str())))
                        })
                        .collect();
                    let mut items = items_by.get(id).cloned().unwrap_or_default();
                    if items.is_empty() {
                        // Manual transfers: derive from OUT legs.
                        let mut by_key: Vec<Value> = Vec::new();
                        for leg in &row_legs {
                            if leg["direction"].as_str() != Some("OUT") {
                                continue;
                            }
                            if let Some(prev) = by_key.iter_mut().find(|i: &&mut Value| {
                                i["productId"] == leg["productId"]
                                    && i["variantId"] == leg["variantId"]
                            }) {
                                let q = prev["quantity"].as_i64().unwrap_or(0)
                                    + leg["quantity"].as_i64().unwrap_or(0);
                                prev["quantity"] = json!(q);
                            } else {
                                by_key.push(json!({
                                    "productId": leg["productId"],
                                    "productName": leg["productName"],
                                    "productSku": leg["productSku"],
                                    "variantId": leg["variantId"],
                                    "variantSku": leg["variantSku"],
                                    "variantLabel": leg["variantLabel"],
                                    "quantity": leg["quantity"],
                                }));
                            }
                        }
                        items = by_key;
                    }
                    let raw = h["status"].as_str().unwrap_or_default();
                    let status = match raw {
                        "FULFILLED" => "COMPLETED",
                        "APPROVAL_FAILED" => "PARTIAL",
                        other => other,
                    };
                    json!({
                        "id": id,
                        "kind": if is_req { "REQUEST" } else { "MANUAL" },
                        "status": status, "rawStatus": raw,
                        "source": {"id": h["sourceWarehouse"]["id"],
                                   "name": h["sourceWarehouse"]["name"]},
                        "destination": {"id": h["destWarehouse"]["id"],
                                        "name": h["destWarehouse"]["name"]},
                        "items": items,
                        "movements": row_legs.iter().map(|l| json!({
                            "ledgerId": l["ledgerId"], "direction": l["direction"],
                            "quantity": l["quantity"], "stockBefore": l["stockBefore"],
                            "stockAfter": l["stockAfter"], "productId": l["productId"],
                            "productName": l["productName"], "variantId": l["variantId"],
                            "variantLabel": l["variantLabel"], "warehouse": l["warehouse"],
                            "performedBy": l["performedBy"], "performedAt": l["performedAt"],
                        })).collect::<Vec<_>>(),
                        "notes": h["notes"],
                        "initiatedBy": h["requestedBy"].as_str()
                            .filter(|x| !x.is_empty())
                            .or_else(|| h["performedBy"].as_str().filter(|x| !x.is_empty()))
                            .unwrap_or("System"),
                        "createdAt": h["createdAt"], "completedAt": h["completedAt"],
                    })
                })
                .collect();
            Ok::<_, ApiError>(json!({"data": data, "meta": repo::meta(total, page, per)}))
        })
    })
    .await?;
    Ok(Json(out))
}

const REQUEST_STATUSES: [&str; 5] = [
    "REQUESTED",
    "APPROVING",
    "FULFILLED",
    "REJECTED",
    "APPROVAL_FAILED",
];
pub(super) const TRANSFER_JSON: &str = r#"jsonb_build_object(
 'tenantId',t.tenant_id,'id',t.id,'idempotencyKey',t."idempotencyKey",
 'sourceWarehouseId',t."sourceWarehouseId",'destWarehouseId',t."destWarehouseId",
 'status',t.status,'notes',t.notes,'performedBy',t."performedBy",
 'requestedBy',t."requestedBy",'orderId',t."orderId",
 'createdAt',to_char(t."createdAt",'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
 'completedAt',CASE WHEN t."completedAt" IS NULL THEN NULL
   ELSE to_char(t."completedAt",'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') END,
 'sourceWarehouse',CASE WHEN sw.id IS NULL THEN NULL ELSE jsonb_build_object(
   'id',sw.id,'name',sw.name,'type',sw.type::text) END,
 'destWarehouse',CASE WHEN dw.id IS NULL THEN NULL ELSE jsonb_build_object(
   'id',dw.id,'name',dw.name,'type',dw.type::text) END)"#;
pub(super) const TRANSFER_JOINS: &str = r#"LEFT JOIN "Warehouse" sw
  ON sw.id=t."sourceWarehouseId" AND sw.tenant_id=$1::uuid
 LEFT JOIN "Warehouse" dw ON dw.id=t."destWarehouseId" AND dw.tenant_id=$1::uuid"#;

/// Attach items + requestedByUser to transfer header rows (shared by
/// list / approve / reject return shapes).
pub(super) async fn enrich_transfers(
    conn: &mut sqlx::PgConnection,
    t: uuid::Uuid,
    headers: Vec<Value>,
) -> Result<Vec<Value>, ApiError> {
    let ids: Vec<String> = headers
        .iter()
        .filter_map(|h| h["id"].as_str().map(str::to_string))
        .collect();
    let mut items_by: HashMap<String, Vec<Value>> = HashMap::new();
    if !ids.is_empty() {
        let items: Vec<(Value,)> = sqlx::query_as(
            r#"SELECT jsonb_build_object('tenantId',i.tenant_id,'id',i.id,
                'transferId',i."transferId",'productId',i."productId",'variantId',i."variantId",
                'quantity',i.quantity,
                'createdAt',to_char(i."createdAt",'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
                'product',CASE WHEN p.id IS NULL THEN NULL ELSE jsonb_build_object(
                  'id',p.id,'name',p.name,'sku',p.sku) END,
                'variant',CASE WHEN v.id IS NULL THEN NULL ELSE jsonb_build_object(
                  'id',v.id,'sku',v.sku) END)
               FROM "StockTransferItem" i
               LEFT JOIN "Product" p ON p.id=i."productId" AND p.tenant_id=$1::uuid
               LEFT JOIN "ProductVariant" v ON v.id=i."variantId" AND v.tenant_id=$1::uuid
               WHERE i.tenant_id=$1::uuid AND i."transferId"=ANY($2::text[])
               ORDER BY i."createdAt" ASC, i.id ASC"#,
        )
        .bind(t)
        .bind(&ids)
        .fetch_all(&mut *conn)
        .await
        .map_err(repo::db_err)?;
        for (it,) in items {
            let tid = it["transferId"].as_str().unwrap_or_default().to_string();
            items_by.entry(tid).or_default().push(it);
        }
    }
    let requesters: Vec<String> = headers
        .iter()
        .filter_map(|h| h["requestedBy"].as_str().map(str::to_string))
        .collect();
    let mut users: HashMap<String, Value> = HashMap::new();
    if !requesters.is_empty() {
        let rows: Vec<(Value,)> = sqlx::query_as(
            r#"SELECT jsonb_build_object('id',id,'firstName',"firstName",
                'lastName',"lastName",'email',email)
               FROM "User" WHERE tenant_id=$1::uuid AND id=ANY($2::text[])"#,
        )
        .bind(t)
        .bind(&requesters)
        .fetch_all(&mut *conn)
        .await
        .map_err(repo::db_err)?;
        for (u,) in rows {
            if let Some(id) = u["id"].as_str() {
                users.insert(id.to_string(), u);
            }
        }
    }
    Ok(headers
        .into_iter()
        .map(|mut h| {
            let id = h["id"].as_str().unwrap_or_default().to_string();
            let user = h["requestedBy"]
                .as_str()
                .and_then(|r| users.get(r).cloned());
            if let Some(o) = h.as_object_mut() {
                o.insert(
                    "items".into(),
                    json!(items_by.get(&id).cloned().unwrap_or_default()),
                );
                o.insert("requestedByUser".into(), user.unwrap_or(Value::Null));
            }
            h
        })
        .collect())
}

pub async fn transfer_requests(
    State(s): State<StockState>,
    ctx: Option<Extension<TenantContext>>,
    Query(q): Query<PageQuery>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    let (page, per) = (clamp_page(&q.page), clamp_per(&q.per_page, 20));
    let out = with_tenant(&s.db, t, ro(), |conn| {
        Box::pin(async move {
            let sql = format!(
                r#"SELECT {TRANSFER_JSON} AS j, count(*) OVER() AS total
                   FROM "StockTransfer" t {TRANSFER_JOINS}
                   WHERE t.tenant_id=$1::uuid AND t.status=ANY($2::text[])
                   ORDER BY t."createdAt" DESC, t.id DESC LIMIT $3 OFFSET $4"#
            );
            let rows: Vec<(Value, i64)> = sqlx::query_as(sqlx::AssertSqlSafe(sql.as_str()))
                .bind(t)
                .bind(&REQUEST_STATUSES[..])
                .bind(per)
                .bind((page - 1) * per)
                .fetch_all(&mut *conn)
                .await
                .map_err(repo::db_err)?;
            let total = rows.first().map(|r| r.1).unwrap_or(0);
            let data = enrich_transfers(conn, t, rows.into_iter().map(|r| r.0).collect()).await?;
            Ok::<_, ApiError>(json!({"data": data, "meta": repo::meta(total, page, per)}))
        })
    })
    .await?;
    Ok(Json(out))
}
