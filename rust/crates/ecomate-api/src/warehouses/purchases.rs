//! Purchases (Node controller/service/drizzle repo): list/detail+summary,
//! create, update (config|items), delete, short-close, cancel.
//! GRN in purchases_grn.rs. Money exact Decimal, Prisma JSON strings.
use super::WarehousesState;
use super::suppliers::{
    ApiError, HandlerResult, db_err, exact_decimal, fstr, meta, money, page_params, ro,
    supplier_json, tenant, ts, ts_opt,
};
use crate::guard::AuthUser;
use crate::tenant_middleware::TenantContext;
use axum::Json;
use axum::extract::{Extension, Path, Query, State};
use ecomate_db::{TxOptions, with_tenant};
use rust_decimal::{Decimal, RoundingStrategy};
use serde::Deserialize;
use serde_json::{Map, Value, json};
use sqlx::PgConnection;
use std::collections::HashMap;
use uuid::Uuid;

pub fn round2(d: Decimal) -> Decimal {
    d.round_dp_with_strategy(2, RoundingStrategy::MidpointAwayFromZero)
}
/// Date field: empty/blank string means "not set" — binding ""
/// into a ::timestamptz cast errors in Postgres (22007) and
/// surfaced as PO-create 500 (same class as coupon dates).
fn fdate(d: &Map<String, Value>, k: &str) -> Option<String> {
    fstr(d, k)
        .flatten()
        .map(|v| v.trim().to_string())
        .filter(|v| !v.is_empty())
}
fn body(v: Value) -> Map<String, Value> {
    match v {
        Value::Object(m) => m,
        _ => Map::new(),
    }
}
#[rustfmt::skip]
pub fn purchase_json(a: &str) -> String {
    format!(r#"jsonb_build_object('tenantId',{a}.tenant_id,'id',{a}.id,'supplierId',{a}."supplierId",'referenceNo',{a}."referenceNo",'orderDate',{},'expectedDate',{},'status',{a}.status::text,'subtotal',{},'taxAmount',{},'discount',{},'total',{},'paidAmount',{},'notes',{a}.notes,'createdBy',{a}."createdBy",'createdAt',{},'updatedAt',{})"#,
        ts(&format!("{a}.\"orderDate\"")), ts_opt(&format!("{a}.\"expectedDate\"")), money(&format!("{a}.subtotal")), money(&format!("{a}.\"taxAmount\"")), money(&format!("{a}.discount")), money(&format!("{a}.total")), money(&format!("{a}.\"paidAmount\"")), ts(&format!("{a}.\"createdAt\"")), ts(&format!("{a}.\"updatedAt\"")))
}
#[rustfmt::skip]
pub fn item_json(a: &str) -> String {
    format!(r#"jsonb_build_object('tenantId',{a}.tenant_id,'id',{a}.id,'purchaseId',{a}."purchaseId",'productId',{a}."productId",'variantId',{a}."variantId",'description',{a}.description,'quantity',{a}.quantity,'unitPrice',{},'totalPrice',{},'totalBill',{},'receivedQty',{a}."receivedQty",'shortClosedQty',{a}."shortClosedQty",'shortCloseReason',{a}."shortCloseReason")"#,
        money(&format!("{a}.\"unitPrice\"")), money(&format!("{a}.\"totalPrice\"")), money(&format!("{a}.\"totalBill\"")))
}
#[rustfmt::skip]
pub fn grn_json(a: &str) -> String {
    format!(r#"jsonb_build_object('tenantId',{a}.tenant_id,'id',{a}.id,'grnNumber',{a}."grnNumber",'purchaseId',{a}."purchaseId",'warehouseId',{a}."warehouseId",'receivedBy',{a}."receivedBy",'receivedAt',{},'status',{a}.status,'notes',{a}.notes,'createdAt',{},'clientKey',{a}."clientKey")"#,
        ts(&format!("{a}.\"receivedAt\"")), ts(&format!("{a}.\"createdAt\"")))
}
#[rustfmt::skip]
pub fn grn_item_json(a: &str) -> String {
    format!(r#"jsonb_build_object('tenantId',{a}.tenant_id,'id',{a}.id,'grnId',{a}."grnId",'purchaseItemId',{a}."purchaseItemId",'productId',{a}."productId",'variantId',{a}."variantId",'expectedQty',{a}."expectedQty",'receivedQty',{a}."receivedQty",'acceptedQty',{a}."acceptedQty",'rejectedQty',{a}."rejectedQty",'unitCost',{},'totalCost',{},'damageResponsibility',{a}."damageResponsibility",'freeOfCharge',{a}."freeOfCharge",'lineWarehouseId',{a}."lineWarehouseId")"#,
        money(&format!("{a}.\"unitCost\"")), money(&format!("{a}.\"totalCost\"")))
}
#[rustfmt::skip]
pub fn lot_json(a: &str) -> String {
    format!(r#"jsonb_build_object('tenantId',{a}.tenant_id,'id',{a}.id,'purchaseId',{a}."purchaseId",'grnId',{a}."grnId",'productId',{a}."productId",'variantId',{a}."variantId",'warehouseId',{a}."warehouseId",'lotNumber',{a}."lotNumber",'unitCost',{},'totalCost',{},'quantity',{a}.quantity,'remainingQty',{a}."remainingQty",'receivedAt',{},'createdAt',{},'transferId',{a}."transferId",'sourceConsumptionId',{a}."sourceConsumptionId")"#,
        money(&format!("{a}.\"unitCost\"")), money(&format!("{a}.\"totalCost\"")), ts(&format!("{a}.\"receivedAt\"")), ts(&format!("{a}.\"createdAt\"")))
}
#[rustfmt::skip]
fn product_json() -> String {
    format!(r#"jsonb_build_object('tenantId',p.tenant_id,'id',p.id,'name',p.name,'slug',p.slug,'type',p.type,'description',p.description,'shortDesc',p."shortDesc",'basePrice',{},'salePrice',{},'effectivePrice',{},'sku',p.sku,'managedStockQuantity',p.stock,'lowStockQty',p."lowStockQty",'weightGram',p."weightGram",'customizations',p.customizations,'availabilityMode',p."availabilityMode"::text,'standardCost',{},'categoryId',p."categoryId",'tags',p.tags,'images',p.images,'seoMeta',p."seoMeta",'isFeatured',p."isFeatured",'isActive',p."isActive",'status',p.status,'manageStock',p."manageStock",'syncManagedStock',p."syncManagedStock",'createdAt',{},'updatedAt',{},'brandId',p."brandId",'reservedStock',p."reservedStock",'warehouseId',p."warehouseId",'defaultBinLocationId',p."defaultBinLocationId",'sizeChartId',p."sizeChartId",'videoUrl',p."videoUrl",'detailRows',p."detailRows",'descriptionSections',p."descriptionSections")"#,
        money("p.\"basePrice\""), money("p.\"salePrice\""), money("p.\"effectivePrice\""), money("p.\"standardCost\""), ts("p.\"createdAt\""), ts("p.\"updatedAt\""))
}
#[rustfmt::skip]
fn variant_json() -> String {
    format!(r#"jsonb_build_object('tenantId',v.tenant_id,'id',v.id,'productId',v."productId",'sku',v.sku,'sortOrder',v."sortOrder",'price',{},'salePrice',{},'managedStockQuantity',v.stock,'standardCost',{},'image',v.image,'images',v.images,'isActive',v."isActive",'createdAt',{},'updatedAt',{},'reservedStock',v."reservedStock",'warehouseId',v."warehouseId",'binLocationId',v."binLocationId")"#,
        money("v.price"), money("v.\"salePrice\""), money("v.\"standardCost\""), ts("v.\"createdAt\""), ts("v.\"updatedAt\""))
}
#[rustfmt::skip]
fn supplier_of() -> String {
    format!(r#"(SELECT {} FROM "Supplier" s WHERE s.tenant_id=$1::uuid AND s.id=pu."supplierId")"#, supplier_json())
}
#[rustfmt::skip]
fn grns_of() -> String {
    format!(r#"COALESCE((SELECT jsonb_agg(x.j ORDER BY x."createdAt" DESC,x.id DESC) FROM (SELECT {} || jsonb_build_object('items',COALESCE((SELECT jsonb_agg({} ORDER BY gi.id ASC) FROM "GoodsReceiptNoteItem" gi WHERE gi.tenant_id=$1::uuid AND gi."grnId"=g.id),'[]'::jsonb)) AS j,g."createdAt",g.id FROM "GoodsReceiptNote" g WHERE g.tenant_id=$1::uuid AND g."purchaseId"=pu.id) x),'[]'::jsonb)"#,
        grn_json("g"), grn_item_json("gi"))
}
pub async fn find_one_in_tx(
    conn: &mut PgConnection,
    t: Uuid,
    id: &str,
) -> Result<Option<Value>, ApiError> {
    let sql = format!(
        r#"SELECT {} || jsonb_build_object('supplier',{},'items',COALESCE((SELECT jsonb_agg({} || jsonb_build_object('product',(SELECT {} FROM "Product" p WHERE p.tenant_id=$1::uuid AND p.id=i."productId"),'variant',(SELECT {} FROM "ProductVariant" v WHERE v.tenant_id=$1::uuid AND v.id=i."variantId")) ORDER BY i.id ASC) FROM "PurchaseItem" i WHERE i.tenant_id=$1::uuid AND i."purchaseId"=pu.id),'[]'::jsonb),'costingLots',COALESCE((SELECT jsonb_agg({} ORDER BY cl.id ASC) FROM "CostingLot" cl WHERE cl.tenant_id=$1::uuid AND cl."purchaseId"=pu.id),'[]'::jsonb),'grns',{},'events',COALESCE((SELECT jsonb_agg(x.j ORDER BY x."createdAt" DESC,x.id DESC) FROM (SELECT jsonb_build_object('tenantId',e.tenant_id,'id',e.id,'purchaseId',e."purchaseId",'type',e.type,'message',e.message,'data',e.data,'performedBy',e."performedBy",'createdAt',{}) AS j,e."createdAt",e.id FROM "PurchaseEvent" e WHERE e.tenant_id=$1::uuid AND e."purchaseId"=pu.id ORDER BY e."createdAt" DESC,e.id DESC LIMIT 100) x),'[]'::jsonb)) AS j FROM "Purchase" pu WHERE pu.tenant_id=$1::uuid AND pu.id=$2"#,
        purchase_json("pu"),
        supplier_of(),
        item_json("i"),
        product_json(),
        variant_json(),
        lot_json("cl"),
        grns_of(),
        ts("e.\"createdAt\"")
    );
    let r: Option<(Value,)> = sqlx::query_as(sqlx::AssertSqlSafe(sql.as_str()))
        .bind(t)
        .bind(id)
        .fetch_optional(&mut *conn)
        .await
        .map_err(db_err)?;
    Ok(r.map(|x| x.0))
}
fn num(v: &Value) -> f64 {
    match v {
        Value::Number(n) => n.as_f64().unwrap_or(0.0),
        Value::String(s) => s.parse().unwrap_or(0.0),
        _ => 0.0,
    }
}
pub fn add_summary(mut purchase: Value) -> Value {
    let grns = purchase
        .get("grns")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    let items = purchase
        .get("items")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    let (mut ov, mut av, mut sv, mut sd, mut cd, mut rq) = (0.0, 0.0, 0.0, 0.0, 0.0, 0i64);
    let mut out_items = Vec::new();
    for i in &items {
        let iid = i.get("id").and_then(Value::as_str).unwrap_or_default();
        let mut lines = Vec::new();
        for g in &grns {
            for l in g
                .get("items")
                .and_then(Value::as_array)
                .into_iter()
                .flatten()
            {
                if l.get("purchaseItemId").and_then(Value::as_str) == Some(iid) {
                    let mut l = l.clone();
                    if let Some(o) = l.as_object_mut() {
                        for k in ["grnNumber", "receivedAt", "receivedBy", "warehouseId"] {
                            o.insert(k.into(), g.get(k).cloned().unwrap_or(Value::Null));
                        }
                    }
                    lines.push(l);
                }
            }
        }
        let sum = |k: &str| lines.iter().map(|l| num(&l[k])).sum::<f64>();
        let (received, accepted, rejected) =
            (sum("receivedQty"), sum("acceptedQty"), sum("rejectedQty"));
        let (qty, short_closed) = (num(&i["quantity"]), num(&i["shortClosedQty"]));
        let unit_base = if qty > 0.0 {
            num(&i["totalBill"]) / qty
        } else {
            0.0
        };
        let dmg = |company: bool| {
            lines
                .iter()
                .filter(|l| (l["damageResponsibility"].as_str() == Some("company")) == company)
                .map(|l| num(&l["rejectedQty"]) * unit_base)
                .sum::<f64>()
        };
        ov += num(&i["totalBill"]);
        av += lines.iter().map(|l| num(&l["totalCost"])).sum::<f64>();
        sv += short_closed * unit_base;
        sd += dmg(false);
        cd += dmg(true);
        let remaining = (qty - received - short_closed).max(0.0);
        rq += remaining as i64;
        out_items.push(json!({"purchaseItemId":iid,"ordered":i["quantity"],"received":received,"accepted":accepted,"rejected":rejected,"shortClosed":short_closed,"shortCloseReason":i.get("shortCloseReason").cloned().unwrap_or(Value::Null),"remaining":remaining,"done":accepted+rejected+short_closed>=qty,"unitBase":unit_base,"lines":lines}));
    }
    if let Some(o) = purchase.as_object_mut() {
        o.insert("summary".into(), json!({"items":out_items,"totals":{"orderedValue":ov,"acceptedValue":av,"shortClosedValue":sv,"supplierDamageValue":sd,"companyDamageValue":cd,"remainingQty":rq}}));
    }
    purchase
}
pub async fn mint_number(
    conn: &mut PgConnection,
    t: Uuid,
    prefix: &str,
) -> Result<String, ApiError> {
    let now = time::OffsetDateTime::now_utc() + time::Duration::hours(6);
    let date = format!(
        "{:02}{:02}{:02}",
        now.year() % 100,
        now.month() as u8,
        now.day()
    );
    let seq = ecomate_db::mint::mint_named_counter(
        conn,
        t,
        "PurchaseCounter",
        &date,
        &[
            ecomate_db::mint::MintTarget::new("Purchase", "referenceNo", format!("PO-{date}-")),
            ecomate_db::mint::MintTarget::new(
                "GoodsReceiptNote",
                "grnNumber",
                format!("GRN-{date}-"),
            ),
        ],
    )
    .await
    .map_err(db_err)?;
    Ok(format!("{prefix}-{date}-{seq:04}"))
}
pub async fn recompute_status(
    conn: &mut PgConnection,
    t: Uuid,
    id: &str,
    fallback: &str,
) -> Result<String, ApiError> {
    let rows: Vec<(i64, i64, i64, i64, i64)> = sqlx::query_as(r#"SELECT i.quantity::bigint,i."shortClosedQty"::bigint,COALESCE(SUM(g."receivedQty"),0)::bigint,COALESCE(SUM(g."acceptedQty"),0)::bigint,COALESCE(SUM(g."rejectedQty"),0)::bigint FROM "PurchaseItem" i LEFT JOIN "GoodsReceiptNoteItem" g ON g."purchaseItemId"=i.id AND g.tenant_id=$1::uuid WHERE i.tenant_id=$1::uuid AND i."purchaseId"=$2 GROUP BY i.id,i.quantity,i."shortClosedQty""#)
        .bind(t).bind(id).fetch_all(&mut *conn).await.map_err(db_err)?;
    if rows.is_empty() {
        return Ok(fallback.into());
    }
    if rows.iter().all(|r| r.3 + r.4 + r.1 >= r.0) {
        return Ok("received".into());
    }
    if rows.iter().any(|r| r.2 > 0 || r.1 > 0) {
        return Ok("partially_received".into());
    }
    Ok(fallback.into())
}
pub async fn insert_event(
    conn: &mut PgConnection,
    t: Uuid,
    purchase_id: &str,
    ty: &str,
    message: &str,
    data: Value,
    performed_by: Option<&str>,
) -> Result<(), ApiError> {
    sqlx::query(r#"INSERT INTO "PurchaseEvent" (tenant_id,id,"purchaseId",type,message,data,"performedBy","createdAt") VALUES ($1::uuid,$2,$3,$4,$5,$6::jsonb,$7,(now() AT TIME ZONE 'UTC'))"#)
        .bind(t).bind(Uuid::new_v4().to_string()).bind(purchase_id).bind(ty).bind(message).bind(data.to_string()).bind(performed_by).execute(&mut *conn).await.map_err(db_err)?;
    Ok(())
}
async fn validate_supplier(
    conn: &mut PgConnection,
    t: Uuid,
    supplier_id: &str,
) -> Result<(), ApiError> {
    let r: Option<(String,)> =
        sqlx::query_as(r#"SELECT id FROM "Supplier" WHERE tenant_id=$1::uuid AND id=$2 LIMIT 1"#)
            .bind(t)
            .bind(supplier_id)
            .fetch_optional(&mut *conn)
            .await
            .map_err(db_err)?;
    if r.is_none() {
        return Err(ApiError::not_found(format!(
            "Supplier with ID {supplier_id} not found"
        )));
    }
    Ok(())
}
pub struct ItemInput {
    pub product_id: String,
    pub variant_id: Option<String>,
    pub quantity: i64,
    pub total_bill: Decimal,
}
fn parse_items(d: &Map<String, Value>) -> Vec<ItemInput> {
    d.get("items")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter_map(|i| {
            let o = i.as_object()?;
            Some(ItemInput {
                product_id: o.get("productId")?.as_str()?.to_string(),
                variant_id: o
                    .get("variantId")
                    .and_then(Value::as_str)
                    .map(str::to_string),
                quantity: o.get("quantity").and_then(Value::as_i64).unwrap_or(0),
                total_bill: exact_decimal(o.get("totalBill")).unwrap_or_default(),
            })
        })
        .collect()
}
async fn validate_items(
    conn: &mut PgConnection,
    t: Uuid,
    items: &[ItemInput],
) -> Result<(), ApiError> {
    for item in items {
        let p: Option<(String, String)> = sqlx::query_as(
            r#"SELECT id,type::text FROM "Product" WHERE tenant_id=$1::uuid AND id=$2 LIMIT 1"#,
        )
        .bind(t)
        .bind(&item.product_id)
        .fetch_optional(&mut *conn)
        .await
        .map_err(db_err)?;
        let Some((_, ty)) = p else {
            return Err(ApiError::bad(format!(
                "Product {} not found",
                item.product_id
            )));
        };
        if let Some(variant_id) = &item.variant_id {
            let v: Option<(String, String)> = sqlx::query_as(r#"SELECT id,"productId" FROM "ProductVariant" WHERE tenant_id=$1::uuid AND id=$2 LIMIT 1"#)
                .bind(t).bind(variant_id).fetch_optional(&mut *conn).await.map_err(db_err)?;
            if v.is_none_or(|r| r.1 != item.product_id) {
                return Err(ApiError::bad(format!(
                    "Variant {variant_id} does not belong to product {}",
                    item.product_id
                )));
            }
        } else if ty == "variable" {
            return Err(ApiError::bad(format!(
                "Product {} is variable — select a variant",
                item.product_id
            )));
        }
    }
    Ok(())
}
async fn insert_items(
    conn: &mut PgConnection,
    t: Uuid,
    purchase_id: &str,
    items: &[ItemInput],
) -> Result<Vec<Value>, ApiError> {
    let sql = format!(
        r#"INSERT INTO "PurchaseItem" AS i (tenant_id,id,"purchaseId","productId","variantId",description,quantity,"unitPrice","totalPrice","totalBill","receivedQty","shortClosedQty","shortCloseReason") VALUES ($1::uuid,$2,$3,$4,$5,NULL,$6,$7::numeric,$8::numeric,$8::numeric,0,0,NULL) RETURNING {} AS j"#,
        item_json("i")
    );
    let mut out = Vec::new();
    for item in items {
        if item.quantity == 0 {
            return Err(ApiError::bad("quantity must not be 0"));
        }
        let unit = round2(item.total_bill / Decimal::from(item.quantity));
        let total = round2(item.total_bill);
        let r: (Value,) = sqlx::query_as(sqlx::AssertSqlSafe(sql.as_str()))
            .bind(t)
            .bind(Uuid::new_v4().to_string())
            .bind(purchase_id)
            .bind(&item.product_id)
            .bind(&item.variant_id)
            .bind(item.quantity)
            .bind(unit.normalize().to_string())
            .bind(total.normalize().to_string())
            .fetch_one(&mut *conn)
            .await
            .map_err(db_err)?;
        out.push(r.0);
    }
    Ok(out)
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ListQuery {
    pub page: Option<String>,
    pub per_page: Option<String>,
    pub status: Option<String>,
    pub supplier_id: Option<String>,
    pub search: Option<String>,
}

pub async fn list_purchases(
    State(s): State<WarehousesState>,
    ctx: Option<Extension<TenantContext>>,
    Query(q): Query<ListQuery>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    let (pg, per) = page_params(&q.page, &q.per_page, 10);
    let search = q.search.clone().filter(|x| !x.trim().is_empty()).map(|x| {
        format!(
            "%{}%",
            x.replace('\\', "\\\\")
                .replace('%', "\\%")
                .replace('_', "\\_")
        )
    });
    let sql = format!(
        r#"SELECT {} || jsonb_build_object('supplier',{},'items',COALESCE((SELECT jsonb_agg({} || jsonb_build_object('product',(SELECT jsonb_build_object('id',p.id,'name',p.name,'images',p.images,'sku',p.sku) FROM "Product" p WHERE p.tenant_id=$1::uuid AND p.id=i."productId"),'variant',(SELECT {} || jsonb_build_object('attributeValues',COALESCE((SELECT jsonb_agg(jsonb_build_object('tenantId',pv.tenant_id,'id',pv.id,'variantId',pv."variantId",'attributeValueId',pv."attributeValueId",'attributeValue',jsonb_build_object('tenantId',av.tenant_id,'id',av.id,'value',av.value,'hexCode',av."hexCode",'image',av.image,'attributeId',av."attributeId",'sortOrder',av."sortOrder")) ORDER BY pv.id ASC) FROM "ProductVariantAttributeValue" pv JOIN "AttributeValue" av ON av.id=pv."attributeValueId" AND av.tenant_id=$1::uuid WHERE pv.tenant_id=$1::uuid AND pv."variantId"=v.id),'[]'::jsonb)) FROM "ProductVariant" v WHERE v.tenant_id=$1::uuid AND v.id=i."variantId")) ORDER BY i.id ASC) FROM "PurchaseItem" i WHERE i.tenant_id=$1::uuid AND i."purchaseId"=pu.id),'[]'::jsonb),'grns',COALESCE((SELECT jsonb_agg(jsonb_build_object('id',g.id) ORDER BY g.id ASC) FROM "GoodsReceiptNote" g WHERE g.tenant_id=$1::uuid AND g."purchaseId"=pu.id),'[]'::jsonb)) AS j,count(*) OVER() AS total FROM "Purchase" pu LEFT JOIN "Supplier" s ON s.id=pu."supplierId" AND s.tenant_id=$1::uuid WHERE pu.tenant_id=$1::uuid AND ($2::text IS NULL OR pu.status::text=$2) AND ($3::text IS NULL OR pu."supplierId"=$3) AND ($4::text IS NULL OR pu."referenceNo" ILIKE $4 ESCAPE '\' OR s.name ILIKE $4 ESCAPE '\') ORDER BY pu."createdAt" DESC,pu.id DESC LIMIT $5 OFFSET $6"#,
        purchase_json("pu"),
        supplier_of(),
        item_json("i"),
        variant_json()
    );
    let out=with_tenant(&s.db,t,ro(),|conn|Box::pin(async move{
        let rows:Vec<(Value,i64)>=sqlx::query_as(sqlx::AssertSqlSafe(sql.as_str())).bind(t).bind(&q.status).bind(&q.supplier_id).bind(&search).bind(per).bind((pg-1)*per).fetch_all(&mut *conn).await.map_err(db_err)?;
        let total=rows.first().map(|r|r.1).unwrap_or(0);
        Ok::<_,ApiError>(json!({"data":rows.into_iter().map(|r|r.0).collect::<Vec<_>>(),"meta":meta(total,pg,per)}))
    })).await?;
    Ok(Json(out))
}

pub async fn create_purchase(
    State(s): State<WarehousesState>,
    ctx: Option<Extension<TenantContext>>,
    Json(v): Json<Value>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    let d = body(v);
    let supplier_id = fstr(&d, "supplierId").flatten().unwrap_or_default();
    let vendor_ref = fstr(&d, "referenceNo").flatten().unwrap_or_default();
    let notes = if vendor_ref.is_empty() {
        fstr(&d, "notes").flatten().unwrap_or_default()
    } else {
        format!(
            "Vendor Ref: {vendor_ref}\n{}",
            fstr(&d, "notes").flatten().unwrap_or_default()
        )
    };
    let items = parse_items(&d);
    let sql = format!(
        r#"INSERT INTO "Purchase" AS pu (tenant_id,id,"supplierId","referenceNo","orderDate","expectedDate",status,subtotal,"taxAmount",discount,total,"paidAmount",notes,"createdBy","createdAt","updatedAt") VALUES ($1::uuid,$2,$3,$4,COALESCE(($5::timestamptz AT TIME ZONE 'UTC'),(now() AT TIME ZONE 'UTC')),($6::timestamptz AT TIME ZONE 'UTC'),'ordered',$7::numeric,0,0,$7::numeric,0,$8,NULL,(now() AT TIME ZONE 'UTC'),(now() AT TIME ZONE 'UTC')) RETURNING {} AS j"#,
        purchase_json("pu")
    );
    let out=with_tenant(&s.db,t,TxOptions::default(),|conn|Box::pin(async move{
        validate_supplier(conn,t,&supplier_id).await?;
        if items.is_empty(){return Err(ApiError::bad("At least one item is required"));}
        validate_items(conn,t,&items).await?;
        let po=mint_number(conn,t,"PO").await?;
        let exact:Decimal=items.iter().map(|i|i.total_bill).sum();
        let purchase_id=Uuid::new_v4().to_string();
        let r:(Value,)=sqlx::query_as(sqlx::AssertSqlSafe(sql.as_str())).bind(t).bind(&purchase_id).bind(&supplier_id).bind(&po).bind(fdate(&d,"orderDate")).bind(fdate(&d,"expectedDate")).bind(round2(exact).normalize().to_string()).bind(&notes).fetch_one(&mut *conn).await.map_err(db_err)?;
        let inserted=insert_items(conn,t,&purchase_id,&items).await?;
        insert_event(conn,t,&purchase_id,"created",&format!("Purchase order {po} created ({} item(s), ৳{})",items.len(),exact.normalize()),json!({"items":items.len(),"subtotal":serde_json::from_str::<Value>(&exact.normalize().to_string()).unwrap_or_default()}),None).await?;
        let sup_sql=format!(r#"SELECT {} AS j FROM "Supplier" s WHERE s.tenant_id=$1::uuid AND s.id=$2"#,supplier_json());
        let supplier:Option<(Value,)>=sqlx::query_as(sqlx::AssertSqlSafe(sup_sql.as_str())).bind(t).bind(&supplier_id).fetch_optional(&mut *conn).await.map_err(db_err)?;
        let mut out=r.0;
        if let Some(o)=out.as_object_mut(){o.insert("supplier".into(),supplier.map(|x|x.0).unwrap_or(Value::Null));o.insert("items".into(),Value::Array(inserted));}
        Ok::<_,ApiError>(out)
    })).await?;
    Ok(Json(out))
}

pub async fn get_purchase(
    State(s): State<WarehousesState>,
    ctx: Option<Extension<TenantContext>>,
    Path(id): Path<String>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    let out = with_tenant(&s.db, t, ro(), |conn| {
        Box::pin(async move {
            find_one_in_tx(conn, t, &id)
                .await?
                .ok_or_else(|| ApiError::not_found(format!("Purchase with ID {id} not found")))
        })
    })
    .await?;
    Ok(Json(add_summary(out)))
}

pub async fn update_purchase(
    State(s): State<WarehousesState>,
    ctx: Option<Extension<TenantContext>>,
    Path(id): Path<String>,
    Json(v): Json<Value>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    let d = body(v);
    let items_present = d.contains_key("items");
    let items = parse_items(&d);
    let out=with_tenant(&s.db,t,TxOptions::default(),|conn|Box::pin(async move{
        let cur:Option<(String,i64)>=sqlx::query_as(r#"SELECT pu.status::text,(SELECT count(*) FROM "GoodsReceiptNote" g WHERE g.tenant_id=$1::uuid AND g."purchaseId"=pu.id) FROM "Purchase" pu WHERE pu.tenant_id=$1::uuid AND pu.id=$2 LIMIT 1"#).bind(t).bind(&id).fetch_optional(&mut *conn).await.map_err(db_err)?;
        let Some((status,grn_count))=cur else{return Err(ApiError::not_found(format!("Purchase with ID {id} not found")));};
        let commercial=["supplierId","orderDate","expectedDate"].iter().any(|k|d.contains_key(*k));
        if grn_count>0&&(items_present||commercial){return Err(ApiError::conflict("Only notes can be updated after goods have been received"));}
        if status=="cancelled"&&(items_present||commercial){return Err(ApiError::conflict("Cancelled purchases are read-only except notes"));}
        if let Some(supplier_id)=fstr(&d,"supplierId").flatten(){validate_supplier(conn,t,&supplier_id).await?;}
        if items_present{
            if items.is_empty(){return Err(ApiError::bad("At least one item is required"));}
            validate_items(conn,t,&items).await?;
            sqlx::query(r#"DELETE FROM "PurchaseItem" WHERE tenant_id=$1::uuid AND "purchaseId"=$2"#).bind(t).bind(&id).execute(&mut *conn).await.map_err(db_err)?;
            insert_items(conn,t,&id,&items).await?;
        }
        let subtotal=if items_present{Some(round2(items.iter().map(|i|i.total_bill).sum::<Decimal>()).normalize().to_string())}else{None};
        let sql=format!(r#"UPDATE "Purchase" AS pu SET "supplierId"=CASE WHEN $3 THEN $4 ELSE "supplierId" END,"orderDate"=CASE WHEN $5 THEN ($6::timestamptz AT TIME ZONE 'UTC') ELSE "orderDate" END,"expectedDate"=CASE WHEN $7 THEN ($8::timestamptz AT TIME ZONE 'UTC') ELSE "expectedDate" END,notes=CASE WHEN $9 THEN $10 ELSE notes END,subtotal=COALESCE($11::numeric,subtotal),total=COALESCE($11::numeric,total),status=CASE WHEN $12 THEN 'ordered'::"PurchaseStatus" ELSE status END,"updatedAt"=(now() AT TIME ZONE 'UTC') WHERE pu.tenant_id=$1::uuid AND pu.id=$2 RETURNING {} AS j"#,purchase_json("pu"));
        let r:Option<(Value,)>=sqlx::query_as(sqlx::AssertSqlSafe(sql.as_str())).bind(t).bind(&id).bind(d.contains_key("supplierId")).bind(fstr(&d,"supplierId").flatten()).bind(d.contains_key("orderDate")).bind(fdate(&d,"orderDate")).bind(d.contains_key("expectedDate")).bind(fdate(&d,"expectedDate")).bind(d.contains_key("notes")).bind(fstr(&d,"notes").flatten()).bind(&subtotal).bind(items_present).fetch_optional(&mut *conn).await.map_err(db_err)?;
        let Some((mut out,))=r else{return Err(ApiError::not_found(format!("Purchase with ID {id} not found")));};
        insert_event(conn,t,&id,"updated","Purchase order updated",json!({}),None).await?;
        let extra_sql=format!(r#"SELECT jsonb_build_object('supplier',{},'items',COALESCE((SELECT jsonb_agg({} ORDER BY i.id ASC) FROM "PurchaseItem" i WHERE i.tenant_id=$1::uuid AND i."purchaseId"=pu.id),'[]'::jsonb),'grns',COALESCE((SELECT jsonb_agg({} ORDER BY g.id ASC) FROM "GoodsReceiptNote" g WHERE g.tenant_id=$1::uuid AND g."purchaseId"=pu.id),'[]'::jsonb)) AS j FROM "Purchase" pu WHERE pu.tenant_id=$1::uuid AND pu.id=$2"#,supplier_of(),item_json("i"),grn_json("g"));
        let extra:(Value,)=sqlx::query_as(sqlx::AssertSqlSafe(extra_sql.as_str())).bind(t).bind(&id).fetch_one(&mut *conn).await.map_err(db_err)?;
        if let (Some(o),Some(e))=(out.as_object_mut(),extra.0.as_object()){for (k,val) in e{o.insert(k.clone(),val.clone());}}
        Ok::<_,ApiError>(out)
    })).await?;
    Ok(Json(out))
}

pub async fn delete_purchase(
    State(s): State<WarehousesState>,
    ctx: Option<Extension<TenantContext>>,
    Path(id): Path<String>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    let sql = format!(
        r#"DELETE FROM "Purchase" AS pu WHERE pu.tenant_id=$1::uuid AND pu.id=$2 RETURNING {} AS j"#,
        purchase_json("pu")
    );
    let out=with_tenant(&s.db,t,TxOptions::default(),|conn|Box::pin(async move{
        let cur:Option<(i64,)>=sqlx::query_as(r#"SELECT (SELECT count(*) FROM "GoodsReceiptNote" g WHERE g.tenant_id=$1::uuid AND g."purchaseId"=pu.id) FROM "Purchase" pu WHERE pu.tenant_id=$1::uuid AND pu.id=$2 LIMIT 1"#).bind(t).bind(&id).fetch_optional(&mut *conn).await.map_err(db_err)?;
        let Some((grn_count,))=cur else{return Err(ApiError::not_found(format!("Purchase with ID {id} not found")));};
        if grn_count>0{return Err(ApiError::conflict("Cannot delete purchase with existing GRNs. Cancel it instead."));}
        let r:Option<(Value,)>=sqlx::query_as(sqlx::AssertSqlSafe(sql.as_str())).bind(t).bind(&id).fetch_optional(&mut *conn).await.map_err(db_err)?;
        r.map(|x|x.0).ok_or_else(||ApiError::not_found(format!("Purchase with ID {id} not found")))
    })).await?;
    Ok(Json(out))
}
async fn guard_status(conn: &mut PgConnection, t: Uuid, id: &str) -> Result<String, ApiError> {
    let r: Option<(String,)> = sqlx::query_as(
        r#"SELECT status::text FROM "Purchase" WHERE tenant_id=$1::uuid AND id=$2 LIMIT 1"#,
    )
    .bind(t)
    .bind(id)
    .fetch_optional(&mut *conn)
    .await
    .map_err(db_err)?;
    r.map(|x| x.0)
        .ok_or_else(|| ApiError::not_found(format!("Purchase with ID {id} not found")))
}
async fn received_by_item(
    conn: &mut PgConnection,
    t: Uuid,
    id: &str,
) -> Result<HashMap<String, i64>, ApiError> {
    let rows: Vec<(String, i64)> = sqlx::query_as(r#"SELECT gi."purchaseItemId",COALESCE(SUM(gi."receivedQty"),0)::int FROM "GoodsReceiptNoteItem" gi JOIN "PurchaseItem" i ON i.id=gi."purchaseItemId" AND i.tenant_id=$1::uuid WHERE gi.tenant_id=$1::uuid AND i."purchaseId"=$2 GROUP BY gi."purchaseItemId""#)
        .bind(t).bind(id).fetch_all(&mut *conn).await.map_err(db_err)?;
    Ok(rows.into_iter().collect())
}
async fn set_status(
    conn: &mut PgConnection,
    t: Uuid,
    id: &str,
    status: &str,
) -> Result<(), ApiError> {
    sqlx::query(r#"UPDATE "Purchase" SET status=$3::"PurchaseStatus","updatedAt"=(now() AT TIME ZONE 'UTC') WHERE tenant_id=$1::uuid AND id=$2"#)
        .bind(t).bind(id).bind(status).execute(&mut *conn).await.map_err(db_err)?;
    Ok(())
}

/// POST short-close: remaining checks, recompute, event, findOne+summary.
/// Duplicate lines re-read shortClosedQty (stricter than Node snapshot).
pub async fn short_close_purchase(
    State(s): State<WarehousesState>,
    ctx: Option<Extension<TenantContext>>,
    user: Option<Extension<AuthUser>>,
    Path(id): Path<String>,
    Json(v): Json<Value>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    let d = body(v);
    let lines: Vec<Value> = d
        .get("items")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    let user_id = user.map(|Extension(u)| u.user_id);
    let out=with_tenant(&s.db,t,TxOptions::default(),|conn|Box::pin(async move{
        let status=guard_status(conn,t,&id).await?;
        if status=="cancelled"{return Err(ApiError::conflict("Purchase is cancelled"));}
        if status=="received"{return Err(ApiError::conflict("Purchase is already fully received"));}
        let received=received_by_item(conn,t,&id).await?;
        let mut total_qty=0i64;
        for line in &lines{
            let item_id=line.get("purchaseItemId").and_then(Value::as_str).unwrap_or_default();
            let qty=line.get("qty").and_then(Value::as_i64).unwrap_or(0);
            let reason=line.get("reason").and_then(Value::as_str).unwrap_or_default();
            let pi:Option<(i64,i64)>=sqlx::query_as(r#"SELECT quantity,"shortClosedQty" FROM "PurchaseItem" WHERE tenant_id=$1::uuid AND id=$2 AND "purchaseId"=$3 LIMIT 1"#).bind(t).bind(item_id).bind(&id).fetch_optional(&mut *conn).await.map_err(db_err)?;
            let Some((quantity,short_closed))=pi else{return Err(ApiError::not_found(format!("Purchase item {item_id} not found in purchase")));};
            if reason.trim().is_empty(){return Err(ApiError::bad(format!("A reason is required to short-close item {item_id}")));}
            let remaining=quantity-received.get(item_id).copied().unwrap_or(0)-short_closed;
            if qty>remaining{return Err(ApiError::conflict(format!("Short-close qty ({qty}) exceeds remaining qty ({remaining}) for item {item_id}")));}
            sqlx::query(r#"UPDATE "PurchaseItem" SET "shortClosedQty"="shortClosedQty"+$3,"shortCloseReason"=$4 WHERE tenant_id=$1::uuid AND id=$2"#).bind(t).bind(item_id).bind(qty).bind(reason.trim()).execute(&mut *conn).await.map_err(db_err)?;
            total_qty+=qty;
        }
        let new_status=recompute_status(conn,t,&id,&status).await?;
        set_status(conn,t,&id,&new_status).await?;
        insert_event(conn,t,&id,"short_closed",&format!("Short-closed {total_qty} unit(s) across {} line(s)",lines.len()),json!({"lines":lines,"status":new_status}),user_id.as_deref()).await?;
        find_one_in_tx(conn,t,&id).await?.ok_or_else(||ApiError::not_found(format!("Purchase with ID {id} not found")))
    })).await?;
    Ok(Json(add_summary(out)))
}

/// POST cancel: short-close remainders, event, findOne+summary.
pub async fn cancel_purchase(
    State(s): State<WarehousesState>,
    ctx: Option<Extension<TenantContext>>,
    user: Option<Extension<AuthUser>>,
    Path(id): Path<String>,
    Json(v): Json<Value>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    let d = body(v);
    let reason = fstr(&d, "reason").flatten().unwrap_or_default();
    let user_id = user.map(|Extension(u)| u.user_id);
    let out=with_tenant(&s.db,t,TxOptions::default(),|conn|Box::pin(async move{
        let status=guard_status(conn,t,&id).await?;
        if status=="cancelled"{return Err(ApiError::conflict("Purchase is already cancelled"));}
        if status=="received"{return Err(ApiError::conflict("Purchase is fully received — cancel is no longer possible"));}
        if reason.trim().is_empty(){return Err(ApiError::bad("A reason is required to cancel a purchase"));}
        let received=received_by_item(conn,t,&id).await?;
        let items:Vec<(String,i64,i64)>=sqlx::query_as(r#"SELECT id,quantity,"shortClosedQty" FROM "PurchaseItem" WHERE tenant_id=$1::uuid AND "purchaseId"=$2 ORDER BY id ASC"#).bind(t).bind(&id).fetch_all(&mut *conn).await.map_err(db_err)?;
        let mut closed=0i64;
        for (item_id,quantity,short_closed) in items{
            let remaining=quantity-received.get(&item_id).copied().unwrap_or(0)-short_closed;
            if remaining>0{
                sqlx::query(r#"UPDATE "PurchaseItem" SET "shortClosedQty"="shortClosedQty"+$3,"shortCloseReason"=$4 WHERE tenant_id=$1::uuid AND id=$2"#).bind(t).bind(&item_id).bind(remaining).bind(format!("PO cancelled: {}",reason.trim())).execute(&mut *conn).await.map_err(db_err)?;
                closed+=remaining;
            }
        }
        set_status(conn,t,&id,"cancelled").await?;
        insert_event(conn,t,&id,"cancelled",&format!("Purchase cancelled ({closed} outstanding unit(s) short-closed): {}",reason.trim()),json!({"closedQty":closed,"reason":reason.trim()}),user_id.as_deref()).await?;
        find_one_in_tx(conn,t,&id).await?.ok_or_else(||ApiError::not_found(format!("Purchase with ID {id} not found")))
    })).await?;
    Ok(Json(add_summary(out)))
}

#[cfg(test)]
mod tests {
    use super::fdate;
    use serde_json::{Map, json};

    #[test]
    fn empty_date_is_unset_not_cast_error() {
        let mut d = Map::new();
        d.insert("orderDate".into(), json!(""));
        d.insert("expectedDate".into(), json!("  "));
        assert_eq!(fdate(&d, "orderDate"), None);
        assert_eq!(fdate(&d, "expectedDate"), None);
        d.insert("orderDate".into(), json!("2026-12-27"));
        assert_eq!(fdate(&d, "orderDate").as_deref(), Some("2026-12-27"));
        assert_eq!(fdate(&d, "missing"), None);
    }
}
