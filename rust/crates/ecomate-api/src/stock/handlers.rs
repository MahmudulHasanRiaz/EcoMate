//! Thin stock read handlers (Node inventory.service.ts +
//! inventory-drizzle.repository.ts). Writes in handlers_write.rs.
use super::dto::*;
use super::repo;
use crate::guard::AuthUser;
use crate::tenant_middleware::TenantContext;
use axum::Json;
use axum::extract::{Extension, Query, State};
use ecomate_db::{AccessMode, DbPool, TxOptions, with_tenant};
use serde_json::{Value, json};
use std::sync::Arc;
use uuid::Uuid;

#[derive(Clone)]
pub struct StockState {
    pub db: Arc<DbPool>,
}
pub(super) fn tenant(ctx: &Option<Extension<TenantContext>>) -> Result<Uuid, ApiError> {
    ctx.as_ref()
        .and_then(|Extension(c)| c.tenant_id.parse().ok())
        .ok_or_else(|| ApiError::bad("Tenant context required"))
}
pub(super) fn email(user: &Option<Extension<AuthUser>>) -> String {
    user.as_ref()
        .map(|Extension(u)| u.email.clone())
        .unwrap_or_default()
}
pub(super) fn ro() -> TxOptions {
    TxOptions {
        access_mode: AccessMode::ReadOnly,
        ..Default::default()
    }
}
pub(super) fn clamp_page(v: &Option<String>) -> i64 {
    v.as_deref()
        .and_then(|s| s.parse::<i64>().ok())
        .filter(|n| *n > 0)
        .unwrap_or(1)
}
pub(super) fn clamp_per(v: &Option<String>, fallback: i64) -> i64 {
    match v.as_deref().and_then(|s| s.parse::<i64>().ok()) {
        Some(n) if n > 0 => n.min(100),
        _ => fallback,
    }
}

pub async fn low_stock(
    State(s): State<StockState>,
    ctx: Option<Extension<TenantContext>>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    let out = with_tenant(&s.db, t, ro(), |conn| {
        Box::pin(async move {
            let products: Vec<(Value,)> = sqlx::query_as(
                r#"SELECT jsonb_build_object('id',id,'productId',id,'name',name,'slug',slug,
                    'stock',stock,'lowStockQty',"lowStockQty",'sku',sku,'images',images,
                    'type','product') FROM "Product"
                   WHERE tenant_id=$1::uuid AND "availabilityMode"='MANAGED_STOCK'
                     AND "isActive"=true AND type<>'variable'
                     AND stock<=COALESCE("lowStockQty",5) ORDER BY name ASC, id ASC"#,
            )
            .bind(t)
            .fetch_all(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            let variants: Vec<(Value,)> = sqlx::query_as(
                r#"SELECT jsonb_build_object('id',pv.id,'productId',p.id,'name',p.name,
                    'slug',p.slug,'stock',pv.stock,'lowStockQty',p."lowStockQty",'sku',p.sku,
                    'images',p.images,'variantImage',pv.image,'type','variant',
                    'variantSku',COALESCE(pv.sku,''),
                    'variantAttributes',COALESCE((SELECT string_agg(av.value,' / ' ORDER BY av.value)
                      FROM "ProductVariantAttributeValue" pvav
                      JOIN "AttributeValue" av ON av.id=pvav."attributeValueId"
                        AND av.tenant_id=$1::uuid
                      WHERE pvav.tenant_id=$1::uuid AND pvav."variantId"=pv.id),pv.sku,''))
                   FROM "Product" p JOIN "ProductVariant" pv
                     ON pv."productId"=p.id AND pv.tenant_id=$1::uuid
                   WHERE p.tenant_id=$1::uuid AND p."isActive"=true AND p.type='variable'
                     AND p."availabilityMode"='MANAGED_STOCK'
                     AND pv.stock<=COALESCE(p."lowStockQty",5)
                   ORDER BY p.name ASC, pv.id ASC"#,
            )
            .bind(t)
            .fetch_all(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            let mut all: Vec<Value> = Vec::new();
            for (mut v,) in products.into_iter().chain(variants) {
                let image = v
                    .get("variantImage")
                    .and_then(Value::as_str)
                    .filter(|x| !x.is_empty())
                    .map(str::to_string)
                    .or_else(|| repo::first_image(&v["images"]));
                if let Some(o) = v.as_object_mut() {
                    o.remove("images");
                    o.remove("variantImage");
                    o.insert("image".into(), json!(image));
                }
                all.push(v);
            }
            Ok::<_, ApiError>(json!({"products": all.clone(), "count": all.len()}))
        })
    })
    .await?;
    Ok(Json(out))
}

pub async fn replenishment(
    State(s): State<StockState>,
    ctx: Option<Extension<TenantContext>>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    let out = with_tenant(&s.db, t, ro(), |conn| {
        Box::pin(async move {
            repo::require_inventory_enabled(conn, t).await?;
            let rows: Vec<(Value,)> = sqlx::query_as(
                r#"SELECT jsonb_build_object('id',p.id,'name',p.name,'sku',p.sku,
                    'lowStockQty',p."lowStockQty",'physical_qty',SUM(pi.quantity),
                    'reserved_qty',SUM(pi."reservedQuantity"),
                    'available',SUM(pi.quantity)-SUM(pi."reservedQuantity"),
                    'threshold',COALESCE(p."lowStockQty",5))
                   FROM "Product" p
                   JOIN "PhysicalInventory" pi ON pi."productId"=p.id AND pi.tenant_id=$1::uuid
                   WHERE p.tenant_id=$1::uuid AND p."isActive"=true
                   GROUP BY p.id,p.name,p.sku,p."lowStockQty"
                   HAVING SUM(pi.quantity)-SUM(pi."reservedQuantity")<=COALESCE(p."lowStockQty",5)
                   ORDER BY p.name ASC, p.id ASC"#,
            )
            .bind(t)
            .fetch_all(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            let products: Vec<Value> = rows.into_iter().map(|r| r.0).collect();
            Ok::<_, ApiError>(json!({"products": products.clone(), "count": products.len()}))
        })
    })
    .await?;
    Ok(Json(out))
}

pub async fn logs(
    State(s): State<StockState>,
    ctx: Option<Extension<TenantContext>>,
    Query(q): Query<PageQuery>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    let (page, per) = (clamp_page(&q.page), clamp_per(&q.per_page, 20));
    let types: Option<Vec<&str>> = q.typ.as_deref().map(|ty| match ty {
        "adjustment" => vec![
            "adjustment",
            "ADJUSTMENT",
            "physical_adjustment",
            "PHYSICAL_ADJUSTMENT",
        ],
        "transfer" => vec!["transfer", "TRANSFER", "TRANSFER_IN", "TRANSFER_OUT"],
        "sale" | "order_fulfilled" => vec![
            "sale",
            "SALE",
            "order_fulfilled",
            "ORDER_FULFILLED",
            "DEDUCTION",
        ],
        "return" => vec!["return", "RETURN"],
        _ => vec![],
    });
    let search = q
        .search
        .as_deref()
        .map(str::trim)
        .filter(|x| !x.is_empty())
        .map(|x| format!("%{}%", repo::escape_like(x)));
    let (wh, pid, ty) = (q.warehouse_id.clone(), q.product_id.clone(), q.typ.clone());
    let out = with_tenant(&s.db, t, ro(), |conn| {
        Box::pin(async move {
            let rows: Vec<(Value, i64)> = sqlx::query_as(
                r#"SELECT jsonb_build_object('id',l.id,'productId',l."productId",
                    'variantId',l."variantId",'warehouseId',l."warehouseId",'quantity',l.quantity,
                    'direction',l.direction::text,'stockBefore',l."stockBefore",
                    'stockAfter',l."stockAfter",'reservedBefore',l."reservedBefore",
                    'reservedAfter',l."reservedAfter",'type',lower(l.type),'reason',l.reason,
                    'note',l.reason,'unitCost',l."unitCost"::text,
                    'performedBy',COALESCE(NULLIF(l."performedBy",''),'System'),
                    'performedAt',to_char(l."createdAt",'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
                    'productName',COALESCE(prod.name,'—'),
                    'sku',COALESCE(NULLIF(v.sku,''),prod.sku,'—'),
                    'warehouseName',w.name,'images',prod.images) AS j,
                    count(*) OVER() AS total
                   FROM "PhysicalInventoryLedger" l
                   LEFT JOIN "Product" prod ON prod.id=l."productId" AND prod.tenant_id=$1::uuid
                   LEFT JOIN "ProductVariant" v ON v.id=l."variantId" AND v.tenant_id=$1::uuid
                   LEFT JOIN "Warehouse" w ON w.id=l."warehouseId" AND w.tenant_id=$1::uuid
                   WHERE l.tenant_id=$1::uuid
                     AND ($2::text IS NULL OR l.id ILIKE $2 ESCAPE '\' OR l.reason ILIKE $2 ESCAPE '\'
                          OR prod.name ILIKE $2 ESCAPE '\' OR prod.sku ILIKE $2 ESCAPE '\')
                     AND ($3::text[] IS NULL OR l.type=ANY($3::text[]))
                     AND ($4::text IS NULL OR lower(l.type)=lower($4))
                     AND ($5::text IS NULL OR l."warehouseId"=$5)
                     AND ($6::text IS NULL OR l."productId"=$6)
                   ORDER BY l."createdAt" DESC, l.id DESC LIMIT $7 OFFSET $8"#,
            )
            .bind(t)
            .bind(&search)
            .bind(types.as_ref().filter(|v| !v.is_empty()))
            .bind(types.as_ref().filter(|v| v.is_empty()).and(ty.as_deref()))
            .bind(&wh)
            .bind(&pid)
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
                    let unit = v["unitCost"].as_str().map(|x| repo::dec_num(repo::dec(Some(x))));
                    if let Some(o) = v.as_object_mut() {
                        o.remove("images");
                        o.insert("variantName".into(), json!(label));
                        o.insert("image".into(), json!(image));
                        o.insert("unitCost".into(), unit.unwrap_or(Value::Null));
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
