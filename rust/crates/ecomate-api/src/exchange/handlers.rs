//! Thin exchange handlers (Node exchange.service.ts).
//! createFromOrder money cascade lives in create.rs.
use super::dto::*;
use super::repo;
use crate::guard::AuthUser;
use crate::tenant_middleware::TenantContext;
use axum::Json;
use axum::extract::{Extension, Path, State};
use ecomate_core::error::HttpError;
use ecomate_db::{AccessMode, DbPool, TxOptions, with_tenant};
use serde_json::{Value, json};
use std::collections::{HashMap, HashSet};
use std::sync::Arc;
use uuid::Uuid;

#[derive(Clone)]
pub struct ExchangeState {
    pub db: Arc<DbPool>,
}

fn tenant(ctx: &Option<Extension<TenantContext>>) -> Result<Uuid, ApiError> {
    ctx.as_ref()
        .and_then(|Extension(c)| c.tenant_id.parse().ok())
        .ok_or_else(|| ApiError(HttpError::forbidden("Tenant context required")))
}
fn ro() -> TxOptions {
    TxOptions {
        access_mode: AccessMode::ReadOnly,
        ..Default::default()
    }
}
fn money(s: &Option<String>) -> f64 {
    s.as_deref().and_then(|v| v.parse().ok()).unwrap_or(0.0)
}

pub async fn settlement_preview(
    State(s): State<ExchangeState>,
    ctx: Option<Extension<TenantContext>>,
    Path(p1): Path<String>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    let out = with_tenant(&s.db, t, ro(), |conn| {
        Box::pin(async move {
            let order: Option<(String, String, String, bool)> = sqlx::query_as(
                r#"SELECT o.id, o."displayId", o.total::text,
                     o."trashedAt" IS NOT NULL
                   FROM "Order" o
                   WHERE o.tenant_id=$1::uuid AND o.id=$2 LIMIT 1"#,
            )
            .bind(t)
            .bind(&p1)
            .fetch_optional(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            let (id, display_id, total, _trashed) = match order {
                Some(o) if !o.3 => o,
                _ => return Err(ApiError::not_found("Order not found")),
            };
            let sums: (Option<String>, Option<String>, Option<String>) = sqlx::query_as(
                r#"SELECT
                   (SELECT sum(p.amount)::text FROM "Payment" p
                    WHERE p.tenant_id=$1::uuid AND p."orderId"=$2
                      AND p.status::text='PAID'),
                   (SELECT sum(o2."exchangedCreditAmount")::text
                    FROM "Order" o2
                    WHERE o2.tenant_id=$1::uuid
                      AND o2."exchangeOfOrderId"=$2
                      AND o2."exchangedCreditAmount" IS NOT NULL),
                   (SELECT sum(r.amount)::text FROM "Refund" r
                    WHERE r.tenant_id=$1::uuid AND r."orderId"=$2
                      AND r."exchangeOrderId" IS NOT NULL
                      AND r.status IN ('pending','approved','completed'))"#,
            )
            .bind(t)
            .bind(&p1)
            .fetch_one(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            let available = (money(&sums.0) - money(&sums.1) - money(&sums.2)).max(0.0);
            Ok::<_, ApiError>(json!({
                "orderId": id, "displayId": display_id,
                "orderTotal": total.parse::<f64>().unwrap_or(0.0),
                "originalPaid": available, "creditAvailable": available
            }))
        })
    })
    .await?;
    Ok(Json(out))
}

pub async fn readiness(
    State(s): State<ExchangeState>,
    ctx: Option<Extension<TenantContext>>,
    Path(p1): Path<String>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    let out = with_tenant(&s.db, t, ro(), |conn| {
        Box::pin(async move {
            let children: Vec<(String, String)> = sqlx::query_as(
                r#"SELECT o.id, o."displayId" FROM "Order" o
                   WHERE o.tenant_id=$1::uuid AND o."exchangeOfOrderId"=$2
                     AND o."trashedAt" IS NULL
                   ORDER BY o."createdAt" ASC, o.id ASC"#,
            )
            .bind(t)
            .bind(&p1)
            .fetch_all(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            // An order is never its own exchange child.
            let children: Vec<_> =
                children.into_iter().filter(|c| c.0 != p1).collect();
            let child_ids: Vec<String> =
                children.iter().map(|c| c.0.clone()).collect();
            let mut items_by_child: HashMap<String, Vec<Value>> = HashMap::new();
            if !child_ids.is_empty() {
                let item_rows: Vec<(String, Value)> = sqlx::query_as(
                    r#"SELECT i."orderId",
                         jsonb_build_object(
                           'productId',i."productId",
                           'variantId',i."variantId",
                           'quantity',i.quantity,
                           'price',i.price::text,
                           'productName',p.name,'productSku',p.sku,
                           'productImages',COALESCE(p.images,'[]'::jsonb),
                           'variantSku',v.sku,'variantImage',v.image,
                           'variantImages',COALESCE(v.images,'[]'::jsonb),
                           'variantIdForAttrs',v.id) AS j
                       FROM "OrderItem" i
                       LEFT JOIN "Product" p ON p.id=i."productId"
                         AND p.tenant_id=$1::uuid
                       LEFT JOIN "ProductVariant" v ON v.id=i."variantId"
                         AND v.tenant_id=$1::uuid
                       WHERE i.tenant_id=$1::uuid
                         AND i."orderId" = ANY($2::text[])
                       ORDER BY i."createdAt" ASC, i.id ASC"#,
                )
                .bind(t)
                .bind(&child_ids)
                .fetch_all(&mut *conn)
                .await
                .map_err(repo::db_err)?;
                let variant_ids: Vec<String> = item_rows
                    .iter()
                    .filter_map(|r| {
                        r.1.get("variantIdForAttrs")
                            .and_then(Value::as_str)
                            .map(str::to_string)
                    })
                    .collect::<HashSet<_>>()
                    .into_iter()
                    .collect();
                let mut attrs: HashMap<String, Vec<Value>> = HashMap::new();
                if !variant_ids.is_empty() {
                    let attr_rows: Vec<(String, Value)> = sqlx::query_as(
                        r#"SELECT pv."variantId",
                             jsonb_build_object(
                               'value',av.value,'hexCode',av."hexCode",
                               'attributeName',a.name) AS j
                           FROM "ProductVariantAttributeValue" pv
                           LEFT JOIN "AttributeValue" av
                             ON av.id=pv."attributeValueId"
                             AND av.tenant_id=$1::uuid
                           LEFT JOIN "Attribute" a
                             ON a.id=av."attributeId"
                             AND a.tenant_id=$1::uuid
                           WHERE pv.tenant_id=$1::uuid
                             AND pv."variantId" = ANY($2::text[])
                           ORDER BY pv.id ASC"#,
                    )
                    .bind(t)
                    .bind(&variant_ids)
                    .fetch_all(&mut *conn)
                    .await
                    .map_err(repo::db_err)?;
                    for (vid, j) in attr_rows {
                        attrs.entry(vid).or_default().push(j);
                    }
                }
                for (order_id, mut j) in item_rows {
                    let vid = j
                        .get("variantIdForAttrs")
                        .and_then(Value::as_str)
                        .map(str::to_string);
                    if let Some(obj) = j.as_object_mut() {
                        obj.remove("variantIdForAttrs");
                        // Node: price Number(Decimal) or null.
                        let price = obj
                            .get("price")
                            .and_then(Value::as_str)
                            .and_then(|v| v.parse::<f64>().ok());
                        obj.insert(
                            "price".into(),
                            price.map(|p| json!(p)).unwrap_or(Value::Null),
                        );
                        obj.insert(
                            "variantAttributes".into(),
                            json!(vid
                                .as_ref()
                                .and_then(|v| attrs.get(v).cloned())
                                .unwrap_or_default()),
                        );
                    }
                    items_by_child.entry(order_id).or_default().push(j);
                }
            }
            let returns: Vec<(String, String, String)> = sqlx::query_as(
                r#"SELECT r.id, r."displayId", r.status::text
                   FROM "Return" r
                   WHERE r.tenant_id=$1::uuid AND r."orderId"=$2
                     AND r.type::text='EXCHANGE'
                   ORDER BY r."createdAt" ASC, r.id ASC"#,
            )
            .bind(t)
            .bind(&p1)
            .fetch_all(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            if children.is_empty() && returns.is_empty() {
                return Ok(json!({
                    "orderId": p1, "linked": false, "exchanges": [],
                    "returns": [], "exchangeDelivered": false,
                    "returnArrived": false, "canConfirmReturned": true,
                    "blockReason": Value::Null
                }));
            }
            let delivered: HashSet<String> = if child_ids.is_empty() {
                HashSet::new()
            } else {
                let rows: Vec<(String,)> = sqlx::query_as(
                    r#"SELECT d."orderId" FROM "Dispatch" d
                       WHERE d.tenant_id=$1::uuid
                         AND d."orderId" = ANY($2::text[])
                         AND d.status::text='DELIVERED'"#,
                )
                .bind(t)
                .bind(&child_ids)
                .fetch_all(&mut *conn)
                .await
                .map_err(repo::db_err)?;
                rows.into_iter().map(|r| r.0).collect()
            };
            let undelivered: Vec<_> = children
                .iter()
                .filter(|c| !delivered.contains(&c.0))
                .collect();
            let exchange_delivered =
                !children.is_empty() && undelivered.is_empty();
            let return_arrived = !returns.is_empty()
                && returns
                    .iter()
                    .all(|r| r.2 == "RECEIVED" || r.2 == "RESTOCKED");
            let block_reason: Option<String> = if !exchange_delivered {
                let first = undelivered.first().copied().or(children.first());
                first.map(|f| {
                    format!(
                        "Cannot mark Returned yet — exchange order {} has not been delivered.",
                        f.1
                    )
                })
            } else if !returns.is_empty() && !return_arrived {
                returns
                    .iter()
                    .find(|r| r.2 != "RECEIVED" && r.2 != "RESTOCKED")
                    .map(|f| {
                        format!(
                            "Cannot mark Returned yet — return {} has not arrived (needs RECEIVED or RESTOCKED).",
                            f.1
                        )
                    })
            } else {
                None
            };
            Ok::<_, ApiError>(json!({
                "orderId": p1, "linked": true,
                "exchanges": children.iter().map(|c| json!({
                    "id": c.0, "displayId": c.1,
                    "delivered": delivered.contains(&c.0),
                    "items": items_by_child.get(&c.0).cloned().unwrap_or_default()
                })).collect::<Vec<_>>(),
                "returns": returns.iter().map(|r| json!({
                    "id": r.0, "displayId": r.1, "status": r.2
                })).collect::<Vec<_>>(),
                "exchangeDelivered": exchange_delivered,
                "returnArrived": return_arrived,
                "canConfirmReturned": block_reason.is_none(),
                "blockReason": block_reason
            }))
        })
    })
    .await?;
    Ok(Json(out))
}

pub async fn find_by_id(
    State(s): State<ExchangeState>,
    ctx: Option<Extension<TenantContext>>,
    Path(p1): Path<String>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    find_exchange(&s, t, &p1).await.map(Json)
}

pub(super) async fn find_exchange(s: &ExchangeState, t: Uuid, p1: &str) -> Result<Value, ApiError> {
    let sql = format!(
        r#"SELECT ({} || jsonb_build_object(
             'status',CASE WHEN os.id IS NULL THEN NULL ELSE {} END,
             'exchangeOfOrder',CASE WHEN eo.id IS NULL THEN NULL ELSE
               jsonb_build_object('id',eo.id,'displayId',eo."displayId",
                 'status',CASE WHEN eos.id IS NULL THEN NULL ELSE
                   jsonb_build_object('name',eos.name) END) END,
             'payments',COALESCE((SELECT jsonb_agg({} ORDER BY pay."createdAt" ASC, pay.id ASC)
               FROM "Payment" pay WHERE pay.tenant_id=$1::uuid
                 AND pay."orderId"=o.id),'[]'::jsonb),
             'refunds',COALESCE((SELECT jsonb_agg({} ORDER BY ref."createdAt" ASC, ref.id ASC)
               FROM "Refund" ref WHERE ref.tenant_id=$1::uuid
                 AND ref."orderId"=o.id),'[]'::jsonb),
             'items',COALESCE((SELECT jsonb_agg(
                 ({} || jsonb_build_object(
                   'product',CASE WHEN p.id IS NULL THEN NULL ELSE
                     jsonb_build_object('id',p.id,'name',p.name,
                       'sku',p.sku,'images',p.images) END,
                   'variant',CASE WHEN v.id IS NULL THEN NULL ELSE
                     jsonb_build_object('id',v.id,'sku',v.sku) END))
                 ORDER BY i."createdAt" ASC, i.id ASC)
               FROM "OrderItem" i
               LEFT JOIN "Product" p ON p.id=i."productId"
                 AND p.tenant_id=$1::uuid
               LEFT JOIN "ProductVariant" v ON v.id=i."variantId"
                 AND v.tenant_id=$1::uuid
               WHERE i.tenant_id=$1::uuid AND i."orderId"=o.id),
               '[]'::jsonb))) AS j,
             o."trashedAt" IS NOT NULL AS trashed
           FROM "Order" o
           LEFT JOIN "OrderStatus" os ON os.id=o."statusId"
             AND os.tenant_id=$1::uuid
           LEFT JOIN "Order" eo ON eo.id=o."exchangeOfOrderId"
             AND eo.tenant_id=$1::uuid
           LEFT JOIN "OrderStatus" eos ON eos.id=eo."statusId"
             AND eos.tenant_id=$1::uuid
           WHERE o.tenant_id=$1::uuid AND o.id=$2 LIMIT 1"#,
        repo::jrow("o"),
        repo::jrow("os"),
        repo::jrow("pay"),
        repo::jrow("ref"),
        repo::jrow("i")
    );
    let p1 = p1.to_string();
    let row = with_tenant(&s.db, t, ro(), |conn| {
        Box::pin(async move {
            let r: Option<(Value, bool)> = sqlx::query_as(sqlx::AssertSqlSafe(sql.as_str()))
                .bind(t)
                .bind(&p1)
                .fetch_optional(&mut *conn)
                .await
                .map_err(repo::db_err)?;
            Ok::<_, ApiError>(r)
        })
    })
    .await?;
    match row {
        Some((v, false)) => Ok(v),
        _ => Err(ApiError::not_found("Exchange order not found")),
    }
}

pub async fn create_from_order(
    State(s): State<ExchangeState>,
    ctx: Option<Extension<TenantContext>>,
    user: Option<Extension<AuthUser>>,
    Path(p1): Path<String>,
    Json(body): Json<Value>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    let dto = validate_create(&body)?;
    let (actor_user_id, actor_email) = user
        .as_ref()
        .map(|Extension(u)| (u.user_id.clone(), u.email.clone()))
        .unwrap_or_default();
    let mode = dto.mode.clone();
    let outcome = with_tenant(&s.db, t, TxOptions::default(), move |conn| {
        Box::pin(async move {
            super::create::create_from_order(conn, t, &p1, &dto, &actor_user_id, &actor_email).await
        })
    })
    .await?;
    let exchange = find_exchange(&s, t, &outcome.exchange_id).await?;
    Ok(Json(json!({
        "exchange": exchange,
        "settlement": outcome.settlement,
        "mode": mode,
        "returnRecord": outcome.return_record
    })))
}
