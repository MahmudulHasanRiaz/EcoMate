//! GRN reads + create validation (Node purchases createGrn/getGrns/
//! getGrn). Create WRITE leg is honest 501: it needs the stock SQL
//! leaf (operateManagedInTx/operatePhysicalInTx) + StockRouter
//! decision, neither in Node evidence nor in Rust yet (stock module
//! is skeleton). Posting GRN/lots/supplier money without stock legs
//! would silently corrupt inventory, so validation + idempotent
//! replay run exactly, then the whole tx refuses before any write.
use super::WarehousesState;
use super::purchases::{grn_item_json, grn_json, item_json, lot_json, purchase_json};
use super::suppliers::{ApiError, HandlerResult, db_err, fstr, ro, supplier_json, tenant};
use crate::guard::AuthUser;
use crate::tenant_middleware::TenantContext;
use axum::Json;
use axum::extract::{Extension, Path, State};
use axum::http::HeaderMap;
use ecomate_db::with_tenant;
use serde_json::{Map, Value};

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

/// POST /api/purchases/{id}/grn — exact Node guard/validation order
/// + clientKey replay, then 501 (stock leaf missing, module doc).
pub async fn create_grn(
    State(s): State<WarehousesState>,
    ctx: Option<Extension<TenantContext>>,
    _user: Option<Extension<AuthUser>>,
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
        .map(str::to_string);
    let warehouse_id = fstr(&d, "warehouseId").flatten().unwrap_or_default();
    let lines: Vec<Value> = d
        .get("items")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    let replay_sql = format!(
        r#"SELECT {} || jsonb_build_object('items',COALESCE((SELECT jsonb_agg({} ORDER BY gi.id ASC) FROM "GoodsReceiptNoteItem" gi WHERE gi.tenant_id=$1::uuid AND gi."grnId"=g.id),'[]'::jsonb)) AS j FROM "GoodsReceiptNote" g WHERE g.tenant_id=$1::uuid AND g."clientKey"=$2 LIMIT 1"#,
        grn_json("g"),
        grn_item_json("gi")
    );
    let out=with_tenant(&s.db,t,ro(),|conn|Box::pin(async move{
        let purchase:Option<(String,)>=sqlx::query_as(r#"SELECT status::text FROM "Purchase" WHERE tenant_id=$1::uuid AND id=$2 LIMIT 1"#).bind(t).bind(&id).fetch_optional(&mut *conn).await.map_err(db_err)?;
        let Some((status,))=purchase else{return Err(ApiError::not_found(format!("Purchase with ID {id} not found")));};
        if status=="cancelled"{return Err(ApiError::conflict("Cannot create GRN for a cancelled purchase"));}
        if let Some(key)=&key{
            let existing:Option<(Value,)>=sqlx::query_as(sqlx::AssertSqlSafe(replay_sql.as_str())).bind(t).bind(key).fetch_optional(&mut *conn).await.map_err(db_err)?;
            if let Some((grn,))=existing{return Ok::<_,ApiError>(grn);}
        }
        let mut warehouse_ids=vec![warehouse_id.clone()];
        for line in &lines{
            if let Some(w)=line.get("lineWarehouseId").and_then(Value::as_str)
                && !warehouse_ids.iter().any(|x|x==w){warehouse_ids.push(w.to_string());}
        }
        for wid in &warehouse_ids{
            let wh:Option<(String,)>=sqlx::query_as(r#"SELECT id FROM "Warehouse" WHERE tenant_id=$1::uuid AND id=$2 LIMIT 1"#).bind(t).bind(wid).fetch_optional(&mut *conn).await.map_err(db_err)?;
            if wh.is_none(){return Err(ApiError::bad(format!("Warehouse {wid} not found")));}
        }
        for line in &lines{
            let item_id=line.get("purchaseItemId").and_then(Value::as_str).unwrap_or_default();
            let qty=|k:&str|line.get(k).and_then(Value::as_i64).unwrap_or(0);
            let (received,accepted,rejected)=(qty("receivedQty"),qty("acceptedQty"),qty("rejectedQty"));
            if received<0{return Err(ApiError::bad(format!("receivedQty must be >= 0 for item {item_id}")));}
            if accepted<0{return Err(ApiError::bad(format!("acceptedQty must be >= 0 for item {item_id}")));}
            if rejected<0{return Err(ApiError::bad(format!("rejectedQty must be >= 0 for item {item_id}")));}
            if accepted+rejected>received{return Err(ApiError::bad(format!("acceptedQty ({accepted}) + rejectedQty ({rejected}) exceeds receivedQty ({received}) for item {item_id}")));}
            #[allow(clippy::type_complexity)]
let pi:Option<(Option<String>,Option<String>,i64,i64,i64)>=sqlx::query_as(r#"SELECT i."productId",i."variantId",i.quantity,i."shortClosedQty",COALESCE((SELECT SUM(gi."receivedQty") FROM "GoodsReceiptNoteItem" gi WHERE gi.tenant_id=$1::uuid AND gi."purchaseItemId"=i.id),0)::int FROM "PurchaseItem" i WHERE i.tenant_id=$1::uuid AND i.id=$2 AND i."purchaseId"=$3 LIMIT 1"#).bind(t).bind(item_id).bind(&id).fetch_optional(&mut *conn).await.map_err(db_err)?;
            let Some((pi_product,pi_variant,quantity,short_closed,prev_received))=pi else{return Err(ApiError::not_found(format!("Purchase item {item_id} not found in purchase")));};
            let d_product=line.get("productId").and_then(Value::as_str);
            let d_variant=line.get("variantId").and_then(Value::as_str);
            if let (Some(dp),Some(pp))=(d_product,&pi_product)
                && dp!=pp{return Err(ApiError::bad(format!("productId {dp} does not match purchase item {item_id}")));}
            if let (Some(dv),Some(pv))=(d_variant,&pi_variant)
                && dv!=pv{return Err(ApiError::bad(format!("variantId {dv} does not match purchase item {item_id}")));}
            if pi_product.is_none()&&d_product.is_none(){return Err(ApiError::bad(format!("productId is required for item {item_id}")));}
            let remaining=quantity-prev_received-short_closed;
            if received>remaining{return Err(ApiError::conflict(format!("Received qty ({}) exceeds remaining qty ({} ordered, {prev_received} already received, {short_closed} short-closed) for item {item_id}",prev_received+received,remaining+prev_received)));}
            if let Some(dv)=d_variant
                && Some(dv)!=pi_variant.as_deref(){
                    let eff_product=pi_product.as_deref().or(d_product).unwrap_or_default();
                    let variant:Option<(String,)>=sqlx::query_as(r#"SELECT "productId" FROM "ProductVariant" WHERE tenant_id=$1::uuid AND id=$2 LIMIT 1"#).bind(t).bind(dv).fetch_optional(&mut *conn).await.map_err(db_err)?;
                    if variant.is_none_or(|r|r.0!=eff_product){return Err(ApiError::bad(format!("Variant {dv} does not belong to product {eff_product}")));}
                }
        }
        Err(ApiError::not_ported("GRN write leg (stock operateManaged/operatePhysical + StockRouter decision + costing lots + supplier money)"))
    })).await?;
    Ok(Json(out))
}
