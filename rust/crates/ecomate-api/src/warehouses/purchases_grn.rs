//! GRN reads + create (Node purchases createGrn/getGrns/getGrn).
//! Wave 28 write leg, ONE tenant tx: validation + clientKey replay
//! exactly as before, then GRN header/items, stock leg routed by
//! availabilityMode (INVENTORY_CONTROLLED -> operate_physical,
//! MANAGED_STOCK/null -> operate_managed, ALWAYS_* -> no quantity
//! leg), costing lot per accepted line, PurchaseItem receivedQty,
//! purchase status recompute, supplier totalPurchases/balance +=
//! payable (accepted totalCost + company-responsibility damage;
//! supplier-responsibility damage and free-of-charge lines are not
//! payable), purchase event. Money exact Decimal; any leg failure
//! rolls the whole GRN back.
use super::WarehousesState;
use super::purchases::{
    grn_item_json, grn_json, insert_event, item_json, lot_json, mint_number, purchase_json,
    recompute_status, round2,
};
use super::suppliers::{
    ApiError, HandlerResult, db_err, exact_decimal, fstr, ro, supplier_json, tenant,
};
use crate::guard::AuthUser;
use crate::tenant_middleware::TenantContext;
use axum::Json;
use axum::extract::{Extension, Path, State};
use axum::http::HeaderMap;
use ecomate_db::{TxOptions, with_tenant};
use rust_decimal::Decimal;
use serde_json::{Map, Value, json};
use std::collections::HashMap;
use uuid::Uuid;

fn body(v: Value) -> Map<String, Value> {
    match v {
        Value::Object(m) => m,
        _ => Map::new(),
    }
}

/// GET /api/purchases/{id}/grns — items, costingLots, warehouse.
pub async fn list_grns(
    State(s): State<WarehousesState>,
    ctx: Option<Extension<TenantContext>>,
    Path(id): Path<String>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    let sql = format!(
        r#"SELECT COALESCE(jsonb_agg(x.j ORDER BY x."createdAt" DESC,x.id DESC),'[]'::jsonb) AS j FROM (SELECT {} || jsonb_build_object('items',COALESCE((SELECT jsonb_agg({} ORDER BY gi.id ASC) FROM "GoodsReceiptNoteItem" gi WHERE gi.tenant_id=$1::uuid AND gi."grnId"=g.id),'[]'::jsonb),'costingLots',COALESCE((SELECT jsonb_agg({} ORDER BY cl.id ASC) FROM "CostingLot" cl WHERE cl.tenant_id=$1::uuid AND cl."grnId"=g.id),'[]'::jsonb),'warehouse',(SELECT jsonb_build_object('id',w.id,'name',w.name) FROM "Warehouse" w WHERE w.tenant_id=$1::uuid AND w.id=g."warehouseId")) AS j,g."createdAt",g.id FROM "GoodsReceiptNote" g WHERE g.tenant_id=$1::uuid AND g."purchaseId"=$2) x"#,
        grn_json("g"),
        grn_item_json("gi"),
        lot_json("cl")
    );
    let out = with_tenant(&s.db, t, ro(), |conn| {
        Box::pin(async move {
            let ex: Option<(String,)> = sqlx::query_as(
                r#"SELECT id FROM "Purchase" WHERE tenant_id=$1::uuid AND id=$2 LIMIT 1"#,
            )
            .bind(t)
            .bind(&id)
            .fetch_optional(&mut *conn)
            .await
            .map_err(db_err)?;
            if ex.is_none() {
                return Err(ApiError::not_found(format!(
                    "Purchase with ID {id} not found"
                )));
            }
            let r: (Value,) = sqlx::query_as(sqlx::AssertSqlSafe(sql.as_str()))
                .bind(t)
                .bind(&id)
                .fetch_one(&mut *conn)
                .await
                .map_err(db_err)?;
            Ok::<_, ApiError>(r.0)
        })
    })
    .await?;
    Ok(Json(out))
}

/// GET /api/purchases/grn/{grnId} — items, lots, purchase{supplier,items}.
pub async fn get_grn(
    State(s): State<WarehousesState>,
    ctx: Option<Extension<TenantContext>>,
    Path(grn_id): Path<String>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    let sql = format!(
        r#"SELECT {} || jsonb_build_object('items',COALESCE((SELECT jsonb_agg({} ORDER BY gi.id ASC) FROM "GoodsReceiptNoteItem" gi WHERE gi.tenant_id=$1::uuid AND gi."grnId"=g.id),'[]'::jsonb),'costingLots',COALESCE((SELECT jsonb_agg({} ORDER BY cl.id ASC) FROM "CostingLot" cl WHERE cl.tenant_id=$1::uuid AND cl."grnId"=g.id),'[]'::jsonb),'purchase',(SELECT {} || jsonb_build_object('supplier',(SELECT {} FROM "Supplier" s WHERE s.tenant_id=$1::uuid AND s.id=pu."supplierId"),'items',COALESCE((SELECT jsonb_agg({} ORDER BY i.id ASC) FROM "PurchaseItem" i WHERE i.tenant_id=$1::uuid AND i."purchaseId"=pu.id),'[]'::jsonb)) FROM "Purchase" pu WHERE pu.tenant_id=$1::uuid AND pu.id=g."purchaseId")) AS j FROM "GoodsReceiptNote" g WHERE g.tenant_id=$1::uuid AND g.id=$2"#,
        grn_json("g"),
        grn_item_json("gi"),
        lot_json("cl"),
        purchase_json("pu"),
        supplier_json(),
        item_json("i")
    );
    let out = with_tenant(&s.db, t, ro(), |conn| {
        Box::pin(async move {
            let r: Option<(Value,)> = sqlx::query_as(sqlx::AssertSqlSafe(sql.as_str()))
                .bind(t)
                .bind(&grn_id)
                .fetch_optional(&mut *conn)
                .await
                .map_err(db_err)?;
            r.map(|x| x.0)
                .ok_or_else(|| ApiError::not_found(format!("GRN with ID {grn_id} not found")))
        })
    })
    .await?;
    Ok(Json(out))
}

struct GrnLine {
    purchase_item_id: String,
    product_id: String,
    variant_id: Option<String>,
    warehouse_id: String,
    bin_location_id: Option<String>,
    expected_qty: i64,
    received: i64,
    accepted: i64,
    rejected: i64,
    ordered_qty: i64,
    total_bill: Decimal,
    unit_cost_override: Option<Decimal>,
    damage: Option<String>,
    free_of_charge: bool,
}

/// POST /api/purchases/{id}/grn — exact Node guard/validation order
/// + clientKey replay, then the atomic write leg (module doc).
pub async fn create_grn(
    State(s): State<WarehousesState>,
    ctx: Option<Extension<TenantContext>>,
    user: Option<Extension<AuthUser>>,
    headers: HeaderMap,
    Path(id): Path<String>,
    Json(v): Json<Value>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    let d = body(v);
    let key = headers
        .get("idempotency-key")
        .and_then(|h| h.to_str().ok())
        .map(str::trim)
        .filter(|k| !k.is_empty())
        .map(str::to_string)
        .or_else(|| {
            fstr(&d, "clientKey")
                .flatten()
                .filter(|k| !k.trim().is_empty())
        });
    let warehouse_id = fstr(&d, "warehouseId").flatten().unwrap_or_default();
    let lines: Vec<Value> = d
        .get("items")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    let received_by = fstr(&d, "receivedBy")
        .flatten()
        .filter(|x| !x.trim().is_empty())
        .or_else(|| {
            user.as_ref()
                .map(|Extension(u)| u.email.clone())
                .filter(|x| !x.is_empty())
        });
    let received_at = fstr(&d, "receivedAt").flatten();
    let notes = fstr(&d, "notes").flatten();
    let replay_sql = format!(
        r#"SELECT {} || jsonb_build_object('items',COALESCE((SELECT jsonb_agg({} ORDER BY gi.id ASC) FROM "GoodsReceiptNoteItem" gi WHERE gi.tenant_id=$1::uuid AND gi."grnId"=g.id),'[]'::jsonb)) AS j FROM "GoodsReceiptNote" g WHERE g.tenant_id=$1::uuid AND g."clientKey"=$2 LIMIT 1"#,
        grn_json("g"),
        grn_item_json("gi")
    );
    let by_id_sql = format!(
        r#"SELECT {} || jsonb_build_object('items',COALESCE((SELECT jsonb_agg({} ORDER BY gi.id ASC) FROM "GoodsReceiptNoteItem" gi WHERE gi.tenant_id=$1::uuid AND gi."grnId"=g.id),'[]'::jsonb),'costingLots',COALESCE((SELECT jsonb_agg({} ORDER BY cl.id ASC) FROM "CostingLot" cl WHERE cl.tenant_id=$1::uuid AND cl."grnId"=g.id),'[]'::jsonb)) AS j FROM "GoodsReceiptNote" g WHERE g.tenant_id=$1::uuid AND g.id=$2"#,
        grn_json("g"),
        grn_item_json("gi"),
        lot_json("cl")
    );
    let out = with_tenant(&s.db, t, TxOptions::default(), |conn| {
        Box::pin(async move {
            let purchase: Option<(String, String)> = sqlx::query_as(
                r#"SELECT status::text,"supplierId" FROM "Purchase"
                   WHERE tenant_id=$1::uuid AND id=$2 LIMIT 1 FOR UPDATE"#,
            )
            .bind(t)
            .bind(&id)
            .fetch_optional(&mut *conn)
            .await
            .map_err(db_err)?;
            let Some((status, supplier_id)) = purchase else {
                return Err(ApiError::not_found(format!(
                    "Purchase with ID {id} not found"
                )));
            };
            if status == "cancelled" {
                return Err(ApiError::conflict(
                    "Cannot create GRN for a cancelled purchase",
                ));
            }
            if let Some(key) = &key {
                let existing: Option<(Value,)> =
                    sqlx::query_as(sqlx::AssertSqlSafe(replay_sql.as_str()))
                        .bind(t)
                        .bind(key)
                        .fetch_optional(&mut *conn)
                        .await
                        .map_err(db_err)?;
                if let Some((grn,)) = existing {
                    return Ok::<_, ApiError>(grn);
                }
            }
            let mut warehouse_ids = vec![warehouse_id.clone()];
            for line in &lines {
                if let Some(w) = line.get("lineWarehouseId").and_then(Value::as_str)
                    && !warehouse_ids.iter().any(|x| x == w)
                {
                    warehouse_ids.push(w.to_string());
                }
            }
            for wid in &warehouse_ids {
                let wh: Option<(String,)> = sqlx::query_as(
                    r#"SELECT id FROM "Warehouse" WHERE tenant_id=$1::uuid AND id=$2 LIMIT 1"#,
                )
                .bind(t)
                .bind(wid)
                .fetch_optional(&mut *conn)
                .await
                .map_err(db_err)?;
                if wh.is_none() {
                    return Err(ApiError::bad(format!("Warehouse {wid} not found")));
                }
            }
            if lines.is_empty() {
                return Err(ApiError::bad("At least one item is required"));
            }
            let mut validated: Vec<GrnLine> = Vec::new();
            let mut in_request: HashMap<String, i64> = HashMap::new();
            for line in &lines {
                let item_id = line
                    .get("purchaseItemId")
                    .and_then(Value::as_str)
                    .unwrap_or_default();
                let qty = |k: &str| line.get(k).and_then(Value::as_i64).unwrap_or(0);
                let (received, accepted, rejected) =
                    (qty("receivedQty"), qty("acceptedQty"), qty("rejectedQty"));
                if received < 0 {
                    return Err(ApiError::bad(format!(
                        "receivedQty must be >= 0 for item {item_id}"
                    )));
                }
                if accepted < 0 {
                    return Err(ApiError::bad(format!(
                        "acceptedQty must be >= 0 for item {item_id}"
                    )));
                }
                if rejected < 0 {
                    return Err(ApiError::bad(format!(
                        "rejectedQty must be >= 0 for item {item_id}"
                    )));
                }
                if accepted + rejected > received {
                    return Err(ApiError::bad(format!(
                        "acceptedQty ({accepted}) + rejectedQty ({rejected}) exceeds receivedQty ({received}) for item {item_id}"
                    )));
                }
                #[allow(clippy::type_complexity)]
                let pi: Option<(
                    Option<String>,
                    Option<String>,
                    i64,
                    i64,
                    i64,
                    Option<String>,
                )> = sqlx::query_as(
                    r#"SELECT i."productId",i."variantId",i.quantity,i."shortClosedQty",
                         COALESCE((SELECT SUM(gi."receivedQty") FROM "GoodsReceiptNoteItem" gi
                           WHERE gi.tenant_id=$1::uuid AND gi."purchaseItemId"=i.id),0)::int,
                         i."totalBill"::text
                       FROM "PurchaseItem" i
                       WHERE i.tenant_id=$1::uuid AND i.id=$2 AND i."purchaseId"=$3 LIMIT 1"#,
                )
                .bind(t)
                .bind(item_id)
                .bind(&id)
                .fetch_optional(&mut *conn)
                .await
                .map_err(db_err)?;
                let Some((pi_product, pi_variant, quantity, short_closed, prev_received, total_bill)) =
                    pi
                else {
                    return Err(ApiError::not_found(format!(
                        "Purchase item {item_id} not found in purchase"
                    )));
                };
                let d_product = line.get("productId").and_then(Value::as_str);
                let d_variant = line.get("variantId").and_then(Value::as_str);
                if let (Some(dp), Some(pp)) = (d_product, &pi_product)
                    && dp != pp
                {
                    return Err(ApiError::bad(format!(
                        "productId {dp} does not match purchase item {item_id}"
                    )));
                }
                if let (Some(dv), Some(pv)) = (d_variant, &pi_variant)
                    && dv != pv
                {
                    return Err(ApiError::bad(format!(
                        "variantId {dv} does not match purchase item {item_id}"
                    )));
                }
                if pi_product.is_none() && d_product.is_none() {
                    return Err(ApiError::bad(format!(
                        "productId is required for item {item_id}"
                    )));
                }
                let already = in_request.get(item_id).copied().unwrap_or(0);
                let remaining = quantity - prev_received - already - short_closed;
                if received > remaining {
                    return Err(ApiError::conflict(format!(
                        "Received qty ({}) exceeds remaining qty ({} ordered, {} already received, {short_closed} short-closed) for item {item_id}",
                        prev_received + already + received,
                        remaining + prev_received + already,
                        prev_received + already
                    )));
                }
                if let Some(dv) = d_variant
                    && Some(dv) != pi_variant.as_deref()
                {
                    let eff_product = pi_product.as_deref().or(d_product).unwrap_or_default();
                    let variant: Option<(String,)> = sqlx::query_as(
                        r#"SELECT "productId" FROM "ProductVariant"
                           WHERE tenant_id=$1::uuid AND id=$2 LIMIT 1"#,
                    )
                    .bind(t)
                    .bind(dv)
                    .fetch_optional(&mut *conn)
                    .await
                    .map_err(db_err)?;
                    if variant.is_none_or(|r| r.0 != eff_product) {
                        return Err(ApiError::bad(format!(
                            "Variant {dv} does not belong to product {eff_product}"
                        )));
                    }
                }
                let damage = line
                    .get("damageResponsibility")
                    .and_then(Value::as_str)
                    .map(str::to_string);
                if let Some(dmg) = &damage
                    && !matches!(dmg.as_str(), "supplier" | "company")
                {
                    return Err(ApiError::bad(format!(
                        "damageResponsibility must be supplier or company for item {item_id}"
                    )));
                }
                let unit_cost_override = match line.get("unitCost") {
                    None | Some(Value::Null) => None,
                    Some(v) => Some(
                        exact_decimal(Some(v))
                            .filter(|c| *c >= Decimal::ZERO)
                            .ok_or_else(|| {
                                ApiError::bad(format!(
                                    "unitCost must be a non-negative amount for item {item_id}"
                                ))
                            })?,
                    ),
                };
                *in_request.entry(item_id.to_string()).or_insert(0) += received;
                validated.push(GrnLine {
                    purchase_item_id: item_id.to_string(),
                    product_id: pi_product
                        .clone()
                        .or_else(|| d_product.map(str::to_string))
                        .unwrap_or_default(),
                    variant_id: d_variant
                        .map(str::to_string)
                        .or_else(|| pi_variant.clone()),
                    warehouse_id: line
                        .get("lineWarehouseId")
                        .and_then(Value::as_str)
                        .unwrap_or(&warehouse_id)
                        .to_string(),
                    bin_location_id: line
                        .get("binLocationId")
                        .and_then(Value::as_str)
                        .map(str::to_string),
                    expected_qty: quantity,
                    received,
                    accepted,
                    rejected,
                    ordered_qty: quantity,
                    total_bill: total_bill
                        .as_deref()
                        .and_then(|x| x.parse::<Decimal>().ok())
                        .unwrap_or_default(),
                    unit_cost_override,
                    damage,
                    free_of_charge: line
                        .get("freeOfCharge")
                        .and_then(Value::as_bool)
                        .unwrap_or(false),
                });
            }

            // ---- write leg (same tx) ----
            let grn_number = mint_number(conn, t, "GRN").await?;
            let grn_id = Uuid::new_v4().to_string();
            sqlx::query(
                r#"INSERT INTO "GoodsReceiptNote"
                   (tenant_id,id,"grnNumber","purchaseId","warehouseId","receivedBy",
                    "receivedAt",status,notes,"createdAt","clientKey")
                   VALUES ($1::uuid,$2,$3,$4,$5,$6,
                     COALESCE(($7::timestamptz AT TIME ZONE 'UTC'),
                              (now() AT TIME ZONE 'UTC')),
                     'received',$8,(now() AT TIME ZONE 'UTC'),$9)"#,
            )
            .bind(t)
            .bind(&grn_id)
            .bind(&grn_number)
            .bind(&id)
            .bind(&warehouse_id)
            .bind(&received_by)
            .bind(&received_at)
            .bind(&notes)
            .bind(&key)
            .execute(&mut *conn)
            .await
            .map_err(db_err)?;

            let mut payable = Decimal::ZERO;
            for (idx, line) in validated.iter().enumerate() {
                let unit_base = if line.ordered_qty > 0 {
                    line.total_bill / Decimal::from(line.ordered_qty)
                } else {
                    Decimal::ZERO
                };
                let (unit_cost, total_cost) = if line.free_of_charge {
                    (Decimal::ZERO, Decimal::ZERO)
                } else if let Some(over) = line.unit_cost_override {
                    (round2(over), round2(over * Decimal::from(line.accepted)))
                } else if line.ordered_qty > 0 {
                    (
                        round2(unit_base),
                        round2(
                            line.total_bill * Decimal::from(line.accepted)
                                / Decimal::from(line.ordered_qty),
                        ),
                    )
                } else {
                    (Decimal::ZERO, Decimal::ZERO)
                };
                let company_damage =
                    if line.damage.as_deref() == Some("company") && !line.free_of_charge {
                        round2(unit_base * Decimal::from(line.rejected))
                    } else {
                        Decimal::ZERO
                    };
                payable += total_cost + company_damage;

                sqlx::query(
                    r#"INSERT INTO "GoodsReceiptNoteItem"
                       (tenant_id,id,"grnId","purchaseItemId","productId","variantId",
                        "expectedQty","receivedQty","acceptedQty","rejectedQty",
                        "unitCost","totalCost","damageResponsibility","freeOfCharge",
                        "lineWarehouseId")
                       VALUES ($1::uuid,$2,$3,$4,$5,$6,$7,$8,$9,$10,
                               $11::numeric,$12::numeric,$13,$14,$15)"#,
                )
                .bind(t)
                .bind(Uuid::new_v4().to_string())
                .bind(&grn_id)
                .bind(&line.purchase_item_id)
                .bind(&line.product_id)
                .bind(&line.variant_id)
                .bind(line.expected_qty)
                .bind(line.received)
                .bind(line.accepted)
                .bind(line.rejected)
                .bind(unit_cost.normalize().to_string())
                .bind(total_cost.normalize().to_string())
                .bind(&line.damage)
                .bind(line.free_of_charge)
                .bind(&line.warehouse_id)
                .execute(&mut *conn)
                .await
                .map_err(db_err)?;

                sqlx::query(
                    r#"UPDATE "PurchaseItem" SET "receivedQty"="receivedQty"+$3
                       WHERE tenant_id=$1::uuid AND id=$2"#,
                )
                .bind(t)
                .bind(&line.purchase_item_id)
                .bind(line.received)
                .execute(&mut *conn)
                .await
                .map_err(db_err)?;

                if line.accepted > 0 {
                    let mode: Option<(Option<String>,)> = sqlx::query_as(
                        r#"SELECT "availabilityMode"::text FROM "Product"
                           WHERE tenant_id=$1::uuid AND id=$2 LIMIT 1"#,
                    )
                    .bind(t)
                    .bind(&line.product_id)
                    .fetch_optional(&mut *conn)
                    .await
                    .map_err(db_err)?;
                    match mode.and_then(|m| m.0).as_deref() {
                        Some("INVENTORY_CONTROLLED") => {
                            crate::stock::repo_physical::operate_physical(
                                conn,
                                t,
                                "add",
                                &crate::stock::repo_physical::PhysicalOp {
                                    product_id: &line.product_id,
                                    variant_id: line.variant_id.as_deref(),
                                    warehouse_id: &line.warehouse_id,
                                    qty: line.accepted,
                                    bin_location_id: line.bin_location_id.as_deref(),
                                    reference: grn_number.clone(),
                                    performed_by: received_by.as_deref(),
                                    ledger_type: None,
                                    unit_cost: Some(unit_cost.normalize().to_string()),
                                    consumes_reservation: false,
                                },
                            )
                            .await
                            .map_err(|e| ApiError(e.http.clone()))?;
                        }
                        Some("MANAGED_STOCK") | None => {
                            crate::stock::repo_write::operate_managed(
                                conn,
                                t,
                                "add",
                                &crate::stock::repo_write::ManagedOp {
                                    product_id: &line.product_id,
                                    variant_id: line.variant_id.as_deref(),
                                    qty: line.accepted,
                                    reference: grn_number.clone(),
                                    performed_by: received_by.as_deref(),
                                    ledger_type: "ADJUSTMENT",
                                },
                            )
                            .await
                            .map_err(|e| ApiError(e.http.clone()))?;
                        }
                        // ALWAYS_IN_STOCK / ALWAYS_OUT_OF_STOCK: no
                        // quantity leg (availability is mode-driven).
                        _ => {}
                    }
                    sqlx::query(
                        r#"INSERT INTO "CostingLot"
                           (tenant_id,id,"purchaseId","grnId","productId","variantId",
                            "warehouseId","lotNumber","unitCost","totalCost",
                            quantity,"remainingQty","receivedAt")
                           VALUES ($1::uuid,$2,$3,$4,$5,$6,$7,$8,$9::numeric,
                                   $10::numeric,$11,$11,
                                   COALESCE(($12::timestamptz AT TIME ZONE 'UTC'),
                                            (now() AT TIME ZONE 'UTC')))"#,
                    )
                    .bind(t)
                    .bind(Uuid::new_v4().to_string())
                    .bind(&id)
                    .bind(&grn_id)
                    .bind(&line.product_id)
                    .bind(&line.variant_id)
                    .bind(&line.warehouse_id)
                    .bind(format!("{grn_number}-{}", idx + 1))
                    .bind(unit_cost.normalize().to_string())
                    .bind(total_cost.normalize().to_string())
                    .bind(line.accepted)
                    .bind(&received_at)
                    .execute(&mut *conn)
                    .await
                    .map_err(db_err)?;
                }
            }

            if payable != Decimal::ZERO {
                sqlx::query(
                    r#"UPDATE "Supplier"
                       SET "totalPurchases"="totalPurchases"+$3::numeric,
                           balance=balance+$3::numeric,
                           "updatedAt"=(now() AT TIME ZONE 'UTC')
                       WHERE tenant_id=$1::uuid AND id=$2"#,
                )
                .bind(t)
                .bind(&supplier_id)
                .bind(round2(payable).normalize().to_string())
                .execute(&mut *conn)
                .await
                .map_err(db_err)?;
            }
            let new_status = recompute_status(conn, t, &id, &status).await?;
            sqlx::query(
                r#"UPDATE "Purchase" SET status=$3::"PurchaseStatus",
                     "updatedAt"=(now() AT TIME ZONE 'UTC')
                   WHERE tenant_id=$1::uuid AND id=$2"#,
            )
            .bind(t)
            .bind(&id)
            .bind(&new_status)
            .execute(&mut *conn)
            .await
            .map_err(db_err)?;
            insert_event(
                conn,
                t,
                &id,
                "grn_received",
                &format!(
                    "Goods received ({grn_number}): {} line(s), payable ৳{}",
                    validated.len(),
                    round2(payable).normalize()
                ),
                json!({"grnId": grn_id, "grnNumber": grn_number,
                       "payable": round2(payable).normalize().to_string(),
                       "status": new_status}),
                received_by.as_deref(),
            )
            .await?;

            let r: (Value,) = sqlx::query_as(sqlx::AssertSqlSafe(by_id_sql.as_str()))
                .bind(t)
                .bind(&grn_id)
                .fetch_one(&mut *conn)
                .await
                .map_err(db_err)?;
            Ok::<_, ApiError>(r.0)
        })
    })
    .await?;
    Ok(Json(out))
}
