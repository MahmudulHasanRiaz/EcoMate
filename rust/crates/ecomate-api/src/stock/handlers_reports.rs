//! Valuation, managed value, managed ledger, reports.
use super::dto::*;
use super::handlers::{StockState, clamp_page, clamp_per, ro, tenant};
use super::repo;
use crate::tenant_middleware::TenantContext;
use axum::Json;
use axum::extract::{Extension, Query, State};
use ecomate_db::with_tenant;
use rust_decimal::Decimal;
use serde_json::{Value, json};

pub async fn valuation(
    State(s): State<StockState>,
    ctx: Option<Extension<TenantContext>>,
    Query(q): Query<PageQuery>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    let search = q
        .search
        .as_deref()
        .filter(|x| !x.is_empty())
        .map(|x| format!("%{}%", repo::escape_like(x)));
    let cat = q.category_id.clone();
    let out = with_tenant(&s.db, t, ro(), |conn| {
        Box::pin(async move {
            let rows: Vec<(Value,)> = sqlx::query_as(
                r#"WITH pi_agg AS (
                     SELECT "productId",SUM(quantity) AS total_qty,
                            SUM("reservedQuantity") AS total_reserved
                     FROM "PhysicalInventory" WHERE tenant_id=$1::uuid GROUP BY "productId"),
                   cl_agg AS (
                     SELECT "productId",SUM("remainingQty"*"unitCost") AS fifo_value,
                            SUM("remainingQty") AS lot_qty
                     FROM "CostingLot"
                     WHERE tenant_id=$1::uuid AND "remainingQty">0 GROUP BY "productId")
                   SELECT jsonb_build_object('id',p.id,'type','product','name',p.name,'sku',p.sku,
                     'physicalQty',COALESCE(pi.total_qty,0),
                     'physicalReserved',COALESCE(pi.total_reserved,0),
                     'lotRemainingQty',COALESCE(cl.lot_qty,0),
                     '_fifo',COALESCE(cl.fifo_value,0)::text,
                     '_standardCost',p."standardCost"::text,
                     'reconciliationStatus',CASE
                       WHEN COALESCE(pi.total_qty,0)<>COALESCE(cl.lot_qty,0)
                       THEN 'RECONCILIATION_NEEDED' ELSE 'OK' END)
                   FROM "Product" p
                   LEFT JOIN pi_agg pi ON pi."productId"=p.id
                   LEFT JOIN cl_agg cl ON cl."productId"=p.id
                   WHERE p.tenant_id=$1::uuid AND p."isActive"=true
                     AND ($2::text IS NULL OR p."categoryId"=$2)
                     AND ($3::text IS NULL OR p.name ILIKE $3 ESCAPE '\'
                          OR p.sku ILIKE $3 ESCAPE '\')
                     AND COALESCE(pi.total_qty,0)>0
                   ORDER BY p.name ASC, p.id ASC"#,
            )
            .bind(t)
            .bind(&cat)
            .bind(&search)
            .fetch_all(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            let (mut total_value, mut total_phys, mut total_lot) = (Decimal::ZERO, 0i64, 0i64);
            let items: Vec<Value> = rows
                .into_iter()
                .map(|(mut v,)| {
                    let fifo = repo::dec(v["_fifo"].as_str());
                    let lot = v["lotRemainingQty"].as_i64().unwrap_or(0);
                    total_value += fifo;
                    total_phys += v["physicalQty"].as_i64().unwrap_or(0);
                    total_lot += lot;
                    if let Some(o) = v.as_object_mut() {
                        o.remove("_fifo");
                        let std_cost = o.remove("_standardCost");
                        o.insert(
                            "unitCost".into(),
                            repo::dec_num(if lot > 0 {
                                fifo / Decimal::from(lot)
                            } else {
                                Decimal::ZERO
                            }),
                        );
                        o.insert(
                            "standardCost".into(),
                            repo::dec_num(repo::dec(std_cost.as_ref().and_then(Value::as_str))),
                        );
                        o.insert("fifoValue".into(), repo::dec_num(fifo));
                    }
                    v
                })
                .collect();
            // Total inventory value must cover managed-stock products
            // too: physical FIFO alone read ৳150 beside 20 products
            // (most managed). Managed leg mirrors managed_valuation
            // (variant stock x variant-or-product standardCost),
            // same category/search scope.
            let managed: Vec<(Option<String>,)> = sqlx::query_as(
                r#"SELECT COALESCE(SUM(x.qty * x.cost),0)::text FROM (
                     SELECT CASE WHEN v.id IS NOT NULL THEN v.stock ELSE p.stock END AS qty,
                            COALESCE(v."standardCost", p."standardCost", 0) AS cost
                     FROM "Product" p
                     LEFT JOIN "ProductVariant" v
                       ON v.tenant_id=$1::uuid AND v."productId"=p.id
                     WHERE p.tenant_id=$1::uuid AND p."isActive"=true
                       AND p."availabilityMode"='MANAGED_STOCK'
                       AND ($2::text IS NULL OR p."categoryId"=$2)
                       AND ($3::text IS NULL OR p.name ILIKE $3 ESCAPE '\'
                            OR p.sku ILIKE $3 ESCAPE '\')) x"#,
            )
            .bind(t)
            .bind(&cat)
            .bind(&search)
            .fetch_all(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            let managed_value = repo::dec(
                managed.first().and_then(|r| r.0.as_deref()),
            );
            Ok::<_, ApiError>(json!({
                "items": items.clone(),
                "totalValue": repo::dec_num(total_value + managed_value),
                "physicalValue": repo::dec_num(total_value),
                "managedValue": repo::dec_num(managed_value),
                "totalPhysicalQty": total_phys, "totalLotQty": total_lot,
                "count": items.len(), "type": "physical_inventory_valuation",
            }))
        })
    })
    .await?;
    Ok(Json(out))
}

pub async fn managed_valuation(
    State(s): State<StockState>,
    ctx: Option<Extension<TenantContext>>,
    Query(q): Query<PageQuery>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    let search = q
        .search
        .as_deref()
        .filter(|x| !x.is_empty())
        .map(|x| format!("%{}%", repo::escape_like(x)));
    let cat = q.category_id.clone();
    let out = with_tenant(&s.db, t, ro(), |conn| {
        Box::pin(async move {
            let rows: Vec<(Value,)> = sqlx::query_as(
                r#"SELECT jsonb_build_object('id',p.id,'name',p.name,'sku',p.sku,
                    'managedStockQuantity',p.stock,'_cost',p."standardCost"::text,
                    'variants',COALESCE((SELECT jsonb_agg(jsonb_build_object(
                        'id',v.id,'sku',v.sku,'managedStockQuantity',v.stock)
                        ORDER BY v.id)
                      FROM "ProductVariant" v
                      WHERE v.tenant_id=$1::uuid AND v."productId"=p.id),'[]'::jsonb))
                   FROM "Product" p
                   WHERE p.tenant_id=$1::uuid AND p."isActive"=true
                     AND p."availabilityMode"='MANAGED_STOCK'
                     AND ($2::text IS NULL OR p."categoryId"=$2)
                     AND ($3::text IS NULL OR p.name ILIKE $3 ESCAPE '\'
                          OR p.sku ILIKE $3 ESCAPE '\')
                   ORDER BY p.id ASC"#,
            )
            .bind(t)
            .bind(&cat)
            .bind(&search)
            .fetch_all(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            let (mut total_value, mut total_stock) = (Decimal::ZERO, 0i64);
            let mut items: Vec<Value> = Vec::new();
            for (p,) in rows {
                let cost = repo::dec(p["_cost"].as_str());
                let variants = p["variants"].as_array().cloned().unwrap_or_default();
                if variants.is_empty() {
                    let stock = p["managedStockQuantity"].as_i64().unwrap_or(0);
                    total_value += cost * Decimal::from(stock);
                    total_stock += stock;
                    items.push(json!({
                        "id": p["id"], "type": "product", "name": p["name"],
                        "sku": p["sku"], "stock": stock,
                        "unitCost": repo::dec_num(cost),
                        "totalValue": repo::dec_num(cost * Decimal::from(stock)),
                    }));
                } else {
                    for v in variants {
                        let stock = v["managedStockQuantity"].as_i64().unwrap_or(0);
                        total_value += cost * Decimal::from(stock);
                        total_stock += stock;
                        items.push(json!({
                            "id": v["id"], "type": "variant", "sku": v["sku"],
                            "stock": stock, "unitCost": repo::dec_num(cost),
                            "totalValue": repo::dec_num(cost * Decimal::from(stock)),
                        }));
                    }
                }
            }
            Ok::<_, ApiError>(json!({
                "items": items.clone(), "totalValue": repo::dec_num(total_value),
                "totalStock": total_stock, "count": items.len(),
                "type": "managed_stock_value",
            }))
        })
    })
    .await?;
    Ok(Json(out))
}

pub async fn ledger(
    State(s): State<StockState>,
    ctx: Option<Extension<TenantContext>>,
    Query(q): Query<PageQuery>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    // LedgerQueryDto: page/perPage @IsInt @Min(1); controller clamps
    // perPage to 100 with fallback 50.
    let page = clamp_page(&q.page);
    let per = clamp_per(&q.per_page, 50);
    let (pid, vid, ty, rt, rid) = (
        q.product_id.clone(),
        q.variant_id.clone(),
        q.typ.clone(),
        q.reference_type.clone(),
        q.reference_id.clone(),
    );
    let out = with_tenant(&s.db, t, ro(), |conn| {
        Box::pin(async move {
            let rows: Vec<(Value, i64)> = sqlx::query_as(
                r#"SELECT jsonb_build_object('tenantId',l.tenant_id,'id',l.id,
                    'productId',l."productId",'variantId',l."variantId",'comboId',l."comboId",
                    'quantity',l.quantity,'direction',l.direction::text,'type',l.type::text,
                    'stockBefore',l."stockBefore",'stockAfter',l."stockAfter",
                    'reservedBefore',l."reservedBefore",'reservedAfter',l."reservedAfter",
                    'referenceType',l."referenceType"::text,'referenceId',l."referenceId",
                    'note',l.note,'reason',l.reason,'performedById',l."performedById",
                    'performedAt',to_char(l."performedAt",'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
                    'reference',l."referenceId",'user',l."performedById",
                    'performedBy',l."performedById",
                    'productName',COALESCE(p.name,'—'),
                    'sku',COALESCE(NULLIF(v.sku,''),p.sku,'—'),'images',p.images) AS j,
                    count(*) OVER() AS total
                   FROM "ManagedStockLedger" l
                   LEFT JOIN "Product" p ON p.id=l."productId" AND p.tenant_id=$1::uuid
                   LEFT JOIN "ProductVariant" v ON v.id=l."variantId" AND v.tenant_id=$1::uuid
                   WHERE l.tenant_id=$1::uuid
                     AND ($2::text IS NULL OR l."productId"=$2)
                     AND ($3::text IS NULL OR l."variantId"=$3)
                     AND ($4::text IS NULL OR l.type::text=$4)
                     AND ($5::text IS NULL OR l."referenceType"::text=$5)
                     AND ($6::text IS NULL OR l."referenceId"=$6)
                   ORDER BY l."performedAt" DESC, l.id DESC LIMIT $7 OFFSET $8"#,
            )
            .bind(t)
            .bind(&pid)
            .bind(&vid)
            .bind(&ty)
            .bind(&rt)
            .bind(&rid)
            .bind(per)
            .bind((page - 1) * per)
            .fetch_all(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            let total = rows.first().map(|r| r.1).unwrap_or(0);
            let vids: Vec<String> = rows
                .iter()
                .filter_map(|r| r.0["variantId"].as_str().map(str::to_string))
                .collect();
            let attrs = repo::variant_attrs(conn, t, &vids).await?;
            let data: Vec<Value> = rows
                .into_iter()
                .map(|(mut v, _)| {
                    let label = v["variantId"]
                        .as_str()
                        .and_then(|id| repo::variant_label(attrs.get(id)));
                    let image = repo::first_image(&v["images"]);
                    if let Some(o) = v.as_object_mut() {
                        o.remove("images");
                        o.insert("variantName".into(), json!(label));
                        o.insert("image".into(), json!(image));
                    }
                    v
                })
                .collect();
            Ok::<_, ApiError>(json!({"data": data, "meta": repo::meta(total, page, per)}))
        })
    })
    .await?;
    Ok(Json(out))
}

pub async fn fast_moving(
    State(s): State<StockState>,
    ctx: Option<Extension<TenantContext>>,
    Query(q): Query<PageQuery>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    let limit = q
        .limit
        .as_deref()
        .and_then(|x| x.parse::<f64>().ok())
        .filter(|x| *x != 0.0)
        .unwrap_or(50.0);
    let cap = (limit as i64).clamp(1, 200);
    let out = with_tenant(&s.db, t, ro(), |conn| {
        Box::pin(async move {
            let rows: Vec<(Value,)> = sqlx::query_as(
                r#"WITH agg AS (
                     SELECT "productId",SUM(ABS(quantity)) AS qty,count(*) AS movements,
                            MAX("createdAt") AS last_at
                     FROM "PhysicalInventoryLedger"
                     WHERE tenant_id=$1::uuid AND direction='OUT'
                       AND type IN ('sale','SALE','order_fulfilled','ORDER_FULFILLED','DEDUCTION')
                     GROUP BY "productId"
                     UNION ALL
                     SELECT "productId",SUM(ABS(quantity)),count(*),MAX("performedAt")
                     FROM "ManagedStockLedger"
                     WHERE tenant_id=$1::uuid AND type='ORDER_DEDUCTION'
                     GROUP BY "productId"),
                   merged AS (
                     SELECT "productId",SUM(qty) AS qty,SUM(movements) AS movements,
                            MAX(last_at) AS last_at
                     FROM agg WHERE "productId" IS NOT NULL GROUP BY "productId")
                   SELECT jsonb_build_object('productId',m."productId",
                     'name',COALESCE(p.name,'—'),'sku',COALESCE(p.sku,'—'),
                     'images',p.images,'qtySold',m.qty,'movements',m.movements,
                     'lastSoldAt',CASE WHEN m.last_at IS NULL THEN NULL
                       ELSE to_char(m.last_at,'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') END,
                     '_price',p."basePrice"::text)
                   FROM merged m
                   LEFT JOIN "Product" p ON p.id=m."productId" AND p.tenant_id=$1::uuid
                   ORDER BY m.qty DESC, m."productId" ASC LIMIT $2"#,
            )
            .bind(t)
            .bind(cap)
            .fetch_all(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            let data: Vec<Value> = rows
                .into_iter()
                .map(|(mut v,)| {
                    let image = repo::first_image(&v["images"]);
                    let price = repo::dec(v["_price"].as_str());
                    if let Some(o) = v.as_object_mut() {
                        o.remove("images");
                        o.remove("_price");
                        o.insert("image".into(), json!(image));
                        o.insert("price".into(), repo::dec_num(price));
                    }
                    v
                })
                .collect();
            Ok::<_, ApiError>(json!({"data": data.clone(), "total": data.len()}))
        })
    })
    .await?;
    Ok(Json(out))
}

pub async fn dead_stock(
    State(s): State<StockState>,
    ctx: Option<Extension<TenantContext>>,
    Query(q): Query<PageQuery>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    let days_in = q
        .days
        .as_deref()
        .and_then(|x| x.parse::<f64>().ok())
        .filter(|x| *x != 0.0)
        .unwrap_or(180.0);
    let days = (days_in as i64).clamp(1, 3650);
    let out = with_tenant(&s.db, t, ro(), |conn| {
        Box::pin(async move {
            let rows: Vec<(Value,)> = sqlx::query_as(
                r#"SELECT jsonb_build_object('productId',p.id,'name',p.name,'sku',p.sku,
                    'images',p.images,'managedQty',p.stock,
                    'physicalQty',COALESCE((SELECT SUM(pi.quantity)
                      FROM "PhysicalInventory" pi
                      WHERE pi.tenant_id=$1::uuid AND pi."productId"=p.id),0),
                    '_cost',p."standardCost"::text,
                    'lastMovementAt',CASE WHEN lm.last_at IS NULL THEN NULL
                      ELSE to_char(lm.last_at,'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') END)
                   FROM "Product" p
                   LEFT JOIN LATERAL (
                     SELECT MAX(x) AS last_at FROM (
                       SELECT MAX("createdAt") AS x FROM "PhysicalInventoryLedger"
                       WHERE tenant_id=$1::uuid AND "productId"=p.id
                       UNION ALL
                       SELECT MAX("performedAt") FROM "ManagedStockLedger"
                       WHERE tenant_id=$1::uuid AND "productId"=p.id) u) lm ON true
                   WHERE p.tenant_id=$1::uuid AND p."isActive"=true"#,
            )
            .bind(t)
            .fetch_all(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            let now = repo::now_millis();
            let cutoff = now - days * 86_400_000;
            let mut data: Vec<Value> = rows
                .into_iter()
                .filter_map(|(mut v,)| {
                    let phys = v["physicalQty"].as_i64().unwrap_or(0);
                    let managed = v["managedQty"].as_i64().unwrap_or(0);
                    if phys <= 0 && managed <= 0 {
                        return None;
                    }
                    let last = v["lastMovementAt"].as_str().and_then(repo::ts_millis);
                    if last.is_some_and(|l| l >= cutoff) {
                        return None;
                    }
                    let basis = if phys > 0 { phys } else { managed };
                    let image = repo::first_image(&v["images"]);
                    let cost = repo::dec(v["_cost"].as_str());
                    if let Some(o) = v.as_object_mut() {
                        o.remove("images");
                        o.remove("_cost");
                        o.insert("image".into(), json!(image));
                        o.insert(
                            "daysSinceMovement".into(),
                            json!(last.map(|l| (now - l) / 86_400_000)),
                        );
                        o.insert(
                            "totalValue".into(),
                            repo::dec_num(cost * Decimal::from(basis)),
                        );
                    }
                    Some(v)
                })
                .collect();
            data.sort_by_key(|v| {
                std::cmp::Reverse(v["daysSinceMovement"].as_i64().unwrap_or(1_000_000_000))
            });
            Ok::<_, ApiError>(json!({"data": data.clone(), "days": days, "total": data.len()}))
        })
    })
    .await?;
    Ok(Json(out))
}

pub async fn aging(
    State(s): State<StockState>,
    ctx: Option<Extension<TenantContext>>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    let out = with_tenant(&s.db, t, ro(), |conn| {
        Box::pin(async move {
            let rows: Vec<(Value,)> = sqlx::query_as(
                r#"SELECT jsonb_build_object('productId',cl."productId",
                    'name',COALESCE(p.name,'—'),'sku',COALESCE(p.sku,'—'),'images',p.images,
                    'stockQty',SUM(cl."remainingQty"),'lotCount',count(*),
                    'oldestReceivedAt',
                      to_char(MIN(cl."receivedAt"),'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
                    '_value',SUM(cl."remainingQty"*cl."unitCost")::text)
                   FROM "CostingLot" cl
                   LEFT JOIN "Product" p ON p.id=cl."productId" AND p.tenant_id=$1::uuid
                   WHERE cl.tenant_id=$1::uuid AND cl."remainingQty">0
                   GROUP BY cl."productId",p.name,p.sku,p.images"#,
            )
            .bind(t)
            .fetch_all(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            let now = repo::now_millis();
            let mut data: Vec<Value> = rows
                .into_iter()
                .map(|(mut v,)| {
                    let oldest = v["oldestReceivedAt"]
                        .as_str()
                        .and_then(repo::ts_millis)
                        .unwrap_or(now);
                    let image = repo::first_image(&v["images"]);
                    let value = repo::dec(v["_value"].as_str());
                    if let Some(o) = v.as_object_mut() {
                        o.remove("images");
                        o.remove("_value");
                        o.insert("image".into(), json!(image));
                        o.insert(
                            "daysInStock".into(),
                            json!(((now - oldest) / 86_400_000).max(0)),
                        );
                        o.insert("totalValue".into(), repo::dec_num(value));
                    }
                    v
                })
                .collect();
            data.sort_by_key(|v| std::cmp::Reverse(v["daysInStock"].as_i64().unwrap_or(0)));
            Ok::<_, ApiError>(json!({"data": data.clone(), "total": data.len()}))
        })
    })
    .await?;
    Ok(Json(out))
}
