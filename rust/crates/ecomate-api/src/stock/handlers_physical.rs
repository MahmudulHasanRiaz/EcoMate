//! GET physical + reservations (Node stock.service listPhysical /
//! listReservations + stock-drizzle.repository bundle).
use super::dto::*;
use super::handlers::{StockState, ro, tenant};
use super::repo;
use crate::tenant_middleware::TenantContext;
use axum::Json;
use axum::extract::{Extension, Query, State};
use ecomate_db::with_tenant;
use serde_json::{Value, json};
use std::collections::HashMap;

const PI_JSON: &str = r#"jsonb_build_object(
 'tenantId',pi.tenant_id,'id',pi.id,'productId',pi."productId",'variantId',pi."variantId",
 'warehouseId',pi."warehouseId",'binLocationId',pi."binLocationId",'quantity',pi.quantity,
 'reservedQuantity',pi."reservedQuantity",
 'createdAt',to_char(pi."createdAt",'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
 'updatedAt',to_char(pi."updatedAt",'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
 'product',CASE WHEN p.id IS NULL THEN NULL ELSE jsonb_build_object(
   'id',p.id,'name',p.name,'sku',p.sku,'images',p.images,'lowStockQty',p."lowStockQty") END,
 'warehouse',CASE WHEN w.id IS NULL THEN NULL ELSE jsonb_build_object(
   'tenantId',w.tenant_id,'id',w.id,'name',w.name,'slug',w.slug,'type',w.type::text,
   'address',w.address,'city',w.city,'country',w.country,'phone',w.phone,'email',w.email,
   'logoUrl',w."logoUrl",'hours',w.hours,'isActive',w."isActive",
   'createdAt',to_char(w."createdAt",'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
   'updatedAt',to_char(w."updatedAt",'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')) END)"#;
const PI_JOINS: &str = r#"FROM "PhysicalInventory" pi
 LEFT JOIN "Product" p ON p.tenant_id=$1::uuid AND p.id=pi."productId"
 LEFT JOIN "Warehouse" w ON w.tenant_id=$1::uuid AND w.id=pi."warehouseId""#;

pub async fn physical_list(
    State(s): State<StockState>,
    ctx: Option<Extension<TenantContext>>,
    Query(q): Query<PageQuery>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    let (pid, wh, bin) = (
        q.product_id.clone(),
        q.warehouse_id.clone(),
        q.bin_location_id.clone(),
    );
    let out = with_tenant(&s.db, t, ro(), |conn| {
        Box::pin(async move {
            repo::require_inventory_enabled(conn, t).await?;
            // binLocationId '' means IS NULL, absent means no filter.
            let sql = format!(
                r#"SELECT {PI_JSON} || jsonb_build_object('binLocation',
                     CASE WHEN bl.id IS NULL THEN NULL ELSE jsonb_build_object(
                       'tenantId',bl.tenant_id,'id',bl.id,'warehouseId',bl."warehouseId",
                       'code',bl.code,'zoneId',bl."zoneId",'rackId',bl."rackId",
                       'shelfId',bl."shelfId",'isActive',bl."isActive",
                       'createdAt',to_char(bl."createdAt",'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')) END)
                   {PI_JOINS}
                   LEFT JOIN "BinLocation" bl
                     ON bl.tenant_id=$1::uuid AND bl.id=pi."binLocationId"
                   WHERE pi.tenant_id=$1::uuid
                     AND ($2::text IS NULL OR pi."productId"=$2)
                     AND ($3::text IS NULL OR pi."warehouseId"=$3)
                     AND ($4::text IS NULL
                          OR ($4='' AND pi."binLocationId" IS NULL)
                          OR pi."binLocationId"=$4)
                   ORDER BY pi."updatedAt" DESC, pi.id DESC"#
            );
            let rows: Vec<(Value,)> = sqlx::query_as(sqlx::AssertSqlSafe(sql.as_str()))
                .bind(t)
                .bind(&pid)
                .bind(&wh)
                .bind(&bin)
                .fetch_all(&mut *conn)
                .await
                .map_err(repo::db_err)?;
            let mut data: Vec<Value> = rows.into_iter().map(|r| r.0).collect();
            let vids: Vec<String> = data
                .iter()
                .filter_map(|r| r["variantId"].as_str().map(str::to_string))
                .collect();
            if !vids.is_empty() {
                let variants: Vec<(Value,)> = sqlx::query_as(
                    r#"SELECT jsonb_build_object('tenantId',v.tenant_id,'id',v.id,
                        'productId',v."productId",'sku',v.sku,'sortOrder',v."sortOrder",
                        'price',v.price::text,'salePrice',v."salePrice"::text,
                        'managedStockQuantity',v.stock,'standardCost',v."standardCost"::text,
                        'image',v.image,'images',v.images,'isActive',v."isActive",
                        'createdAt',to_char(v."createdAt",'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
                        'updatedAt',to_char(v."updatedAt",'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
                        'reservedStock',v."reservedStock",'warehouseId',v."warehouseId",
                        'binLocationId',v."binLocationId")
                       FROM "ProductVariant" v
                       WHERE v.tenant_id=$1::uuid AND v.id=ANY($2::text[])"#,
                )
                .bind(t)
                .bind(&vids)
                .fetch_all(&mut *conn)
                .await
                .map_err(repo::db_err)?;
                // Full attributeValues rows for the variant include.
                let av_rows: Vec<(Value,)> = sqlx::query_as(
                    r#"SELECT jsonb_build_object('tenantId',pvav.tenant_id,'id',pvav.id,
                        'variantId',pvav."variantId",'attributeValueId',pvav."attributeValueId",
                        'attributeValue',CASE WHEN av.id IS NULL THEN NULL ELSE
                          jsonb_build_object('id',av.id,'value',av.value,'attribute',
                            CASE WHEN a.name IS NULL THEN NULL
                                 ELSE jsonb_build_object('name',a.name) END) END)
                       FROM "ProductVariantAttributeValue" pvav
                       LEFT JOIN "AttributeValue" av
                         ON av.tenant_id=$1::uuid AND av.id=pvav."attributeValueId"
                       LEFT JOIN "Attribute" a
                         ON a.tenant_id=$1::uuid AND a.id=av."attributeId"
                       WHERE pvav.tenant_id=$1::uuid AND pvav."variantId"=ANY($2::text[])
                       ORDER BY pvav."variantId" ASC, av."attributeId" ASC,
                                av."sortOrder" ASC, pvav.id ASC"#,
                )
                .bind(t)
                .bind(&vids)
                .fetch_all(&mut *conn)
                .await
                .map_err(repo::db_err)?;
                let mut av_by: HashMap<String, Vec<Value>> = HashMap::new();
                for (av,) in av_rows {
                    let vid = av["variantId"].as_str().unwrap_or_default().to_string();
                    av_by.entry(vid).or_default().push(av);
                }
                let mut by_id: HashMap<String, Value> = HashMap::new();
                for (mut v,) in variants {
                    for f in ["price", "salePrice", "standardCost"] {
                        let d = v[f].as_str().map(|x| repo::dec_num(repo::dec(Some(x))));
                        v[f] = d.unwrap_or(Value::Null);
                    }
                    let id = v["id"].as_str().unwrap_or_default().to_string();
                    if let Some(o) = v.as_object_mut() {
                        o.insert(
                            "attributeValues".into(),
                            json!(av_by.get(&id).cloned().unwrap_or_default()),
                        );
                    }
                    by_id.insert(id, v);
                }
                for row in &mut data {
                    let variant = row["variantId"]
                        .as_str()
                        .and_then(|id| by_id.get(id).cloned());
                    if let Some(o) = row.as_object_mut() {
                        o.insert("variant".into(), variant.unwrap_or(Value::Null));
                    }
                }
            } else {
                for row in &mut data {
                    if let Some(o) = row.as_object_mut() {
                        o.insert("variant".into(), Value::Null);
                    }
                }
            }
            Ok::<_, ApiError>(json!(data))
        })
    })
    .await?;
    Ok(Json(out))
}

pub async fn reservations(
    State(s): State<StockState>,
    ctx: Option<Extension<TenantContext>>,
    Query(q): Query<PageQuery>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    let show_physical = q.warehouse_id.as_deref() != Some("managed");
    let show_managed = matches!(q.warehouse_id.as_deref(), None | Some("managed"));
    let wh_filter = q
        .warehouse_id
        .clone()
        .filter(|w| w != "all" && w != "managed");
    let pid = q.product_id.clone();
    let out = with_tenant(&s.db, t, ro(), |conn| {
        Box::pin(async move {
            let mut results: Vec<Value> = Vec::new();
            if show_physical {
                let sql = format!(
                    r#"SELECT {PI_JSON} {PI_JOINS}
                       WHERE pi.tenant_id=$1::uuid AND pi."reservedQuantity">0
                         AND ($2::text IS NULL OR pi."warehouseId"=$2)
                         AND ($3::text IS NULL OR pi."productId"=$3)
                       ORDER BY pi."updatedAt" DESC, pi.id DESC"#
                );
                let phys: Vec<(Value,)> = sqlx::query_as(sqlx::AssertSqlSafe(sql.as_str()))
                    .bind(t)
                    .bind(&wh_filter)
                    .bind(&pid)
                    .fetch_all(&mut *conn)
                    .await
                    .map_err(repo::db_err)?;
                // ACTIVE reservation records, item then combo (Node order).
                let mut linked: HashMap<String, Vec<Value>> = HashMap::new();
                for table in ["PhysicalReservation", "ComboComponentPhysicalReservation"] {
                    let sql = format!(
                        r#"SELECT r.id, r."orderId", o."displayId", r.quantity::bigint,
                                  to_char(r."createdAt",'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
                                  r."productId", r."variantId", r."warehouseId"
                           FROM "{table}" r
                           LEFT JOIN "Order" o ON o.id=r."orderId" AND o.tenant_id=$1::uuid
                           WHERE r.tenant_id=$1::uuid AND r.status::text='ACTIVE'
                             AND ($2::text IS NULL OR r."warehouseId"=$2)
                             AND ($3::text IS NULL OR r."productId"=$3)
                           ORDER BY r."createdAt" ASC, r.id ASC"#
                    );
                    #[allow(clippy::type_complexity)]
                    // orderId/productId/warehouseId are nullable in the
                    // schema (manual/legacy reservation rows): decoding
                    // them as String failed the WHOLE list with a 500
                    // whenever one such ACTIVE row existed (cycle-12).
                    let rows: Vec<(
                        String,
                        Option<String>,
                        Option<String>,
                        i64,
                        String,
                        Option<String>,
                        Option<String>,
                        Option<String>,
                    )> = sqlx::query_as(sqlx::AssertSqlSafe(sql.as_str()))
                        .bind(t)
                        .bind(&wh_filter)
                        .bind(&pid)
                        .fetch_all(&mut *conn)
                        .await
                        .map_err(repo::db_err)?;
                    for (id, oid, disp, qty, created, prod, var, wh) in rows {
                        let key = format!(
                            "{}|{}|{}",
                            prod.as_deref().unwrap_or_default(),
                            var.as_deref().unwrap_or_default(),
                            wh.as_deref().unwrap_or_default()
                        );
                        linked.entry(key).or_default().push(json!({
                            "id": id, "orderId": oid, "orderDisplayId": disp,
                            "quantity": qty, "createdAt": created,
                        }));
                    }
                }
                for (mut row,) in phys {
                    // Product summary here has no lowStockQty (Node).
                    if let Some(p) = row["product"].as_object_mut() {
                        p.remove("lowStockQty");
                    }
                    let key = format!(
                        "{}|{}|{}",
                        row["productId"].as_str().unwrap_or_default(),
                        row["variantId"].as_str().unwrap_or_default(),
                        row["warehouseId"].as_str().unwrap_or_default()
                    );
                    let links = linked.get(&key).cloned().unwrap_or_default();
                    let since = links
                        .first()
                        .map(|l| l["createdAt"].clone())
                        .unwrap_or_else(|| row["createdAt"].clone());
                    let mut order_ids: Vec<String> = Vec::new();
                    for l in &links {
                        if let Some(oid) = l["orderId"].as_str()
                            && !order_ids.iter().any(|x| x == oid)
                        {
                            order_ids.push(oid.to_string());
                        }
                    }
                    if let Some(o) = row.as_object_mut() {
                        o.insert(
                            "orderId".into(),
                            json!(if order_ids.len() == 1 {
                                Some(order_ids[0].clone())
                            } else {
                                None
                            }),
                        );
                        o.insert(
                            "orderDisplayId".into(),
                            if order_ids.len() == 1 {
                                links[0]["orderDisplayId"].clone()
                            } else {
                                Value::Null
                            },
                        );
                        o.insert("createdAt".into(), since.clone());
                        o.insert("reservedSince".into(), since.clone());
                        o.insert("updatedAt".into(), since);
                        o.insert("reservations".into(), json!(links));
                    }
                    results.push(row);
                }
            }
            if show_managed {
                let items: Vec<(Value,)> = sqlx::query_as(
                    r#"SELECT jsonb_build_object('id',oi.id,'productId',oi."productId",
                        'quantity',CASE WHEN v.id IS NOT NULL THEN v.stock ELSE 0 END,
                        'reservedQuantity',oi.quantity,'orderId',o.id,
                        'orderDisplayId',o."displayId",
                        'createdAt',to_char(oi."createdAt",'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
                        'product',jsonb_build_object('id',p.id,
                          'name',COALESCE(p.name,'Unknown') || CASE WHEN v.id IS NULL THEN ''
                                                 ELSE ' (' || v.sku || ')' END,
                          'sku',COALESCE(NULLIF(v.sku,''),p.sku,''),
                          'images',COALESCE(p.images,'[]'::jsonb)))
                       FROM "OrderItem" oi
                       LEFT JOIN "Product" p ON p.tenant_id=$1::uuid AND p.id=oi."productId"
                       LEFT JOIN "ProductVariant" v
                         ON v.tenant_id=$1::uuid AND v.id=oi."variantId"
                       LEFT JOIN "Order" o ON o.tenant_id=$1::uuid AND o.id=oi."orderId"
                       WHERE oi.tenant_id=$1::uuid AND oi."managedStockReserved"=true
                         AND oi."managedStockDeducted"=false
                         AND ($2::text IS NULL OR oi."productId"=$2)
                       ORDER BY oi."createdAt" ASC, oi.id ASC"#,
                )
                .bind(t)
                .bind(&pid)
                .fetch_all(&mut *conn)
                .await
                .map_err(repo::db_err)?;
                let comps: Vec<(Value,)> = sqlx::query_as(
                    r#"SELECT jsonb_build_object('id',cc.id,'productId',cc."productId",
                        'quantity',CASE WHEN v.id IS NOT NULL THEN v.stock
                                        ELSE COALESCE(p.stock,0) END,
                        'reservedQuantity',cc."totalQuantity",'orderId',o.id,
                        'orderDisplayId',o."displayId",
                        'createdAt',to_char(cc."createdAt",'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
                        'product',jsonb_build_object('id',p.id,
                          'name',COALESCE(p.name,'Unknown Component')
                            || CASE WHEN v.id IS NULL THEN ''
                                    ELSE ' (' || v.sku || ')' END,
                          'sku',COALESCE(NULLIF(v.sku,''),p.sku,''),
                          'images',COALESCE(p.images,'[]'::jsonb)))
                       FROM "OrderItemComboComponent" cc
                       LEFT JOIN "OrderItem" oi
                         ON oi.tenant_id=$1::uuid AND oi.id=cc."orderItemId"
                       LEFT JOIN "Order" o ON o.tenant_id=$1::uuid AND o.id=oi."orderId"
                       LEFT JOIN "Product" p ON p.tenant_id=$1::uuid AND p.id=cc."productId"
                       LEFT JOIN "ProductVariant" v
                         ON v.tenant_id=$1::uuid AND v.id=cc."variantId"
                       WHERE cc.tenant_id=$1::uuid AND cc."managedStockReserved"=true
                         AND cc."managedStockDeducted"=false
                         AND ($2::text IS NULL OR cc."productId"=$2)
                       ORDER BY cc."createdAt" ASC, cc.id ASC"#,
                )
                .bind(t)
                .bind(&pid)
                .fetch_all(&mut *conn)
                .await
                .map_err(repo::db_err)?;
                for (mut v,) in items.into_iter().chain(comps) {
                    let created = v["createdAt"].clone();
                    if let Some(o) = v.as_object_mut() {
                        o.insert("warehouseId".into(), json!("managed"));
                        o.insert("reservedSince".into(), created.clone());
                        o.insert("updatedAt".into(), created);
                        o.insert(
                            "warehouse".into(),
                            json!({"id": "managed", "name": "Managed Stock"}),
                        );
                        o.insert("isManaged".into(), json!(true));
                    }
                    results.push(v);
                }
            }
            results.sort_by_key(|v| {
                std::cmp::Reverse(
                    v["updatedAt"]
                        .as_str()
                        .and_then(repo::ts_millis)
                        .unwrap_or(0),
                )
            });
            Ok::<_, ApiError>(json!(results))
        })
    })
    .await?;
    Ok(Json(out))
}
