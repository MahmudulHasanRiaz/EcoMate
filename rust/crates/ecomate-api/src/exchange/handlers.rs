//! Thin exchange handlers (Node exchange.service.ts).
//! settlementPreview/readiness/findById full SQL legs;
//! createFromOrder runs DTO + every read-only pre-check, then
//! honest 501 before the display-id mint / money cascade.
use super::dto::*;
use super::repo;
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
        Some((v, false)) => Ok(Json(v)),
        _ => Err(ApiError::not_found("Exchange order not found")),
    }
}

pub async fn create_from_order(
    State(s): State<ExchangeState>,
    ctx: Option<Extension<TenantContext>>,
    Path(p1): Path<String>,
    Json(body): Json<Value>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    let dto = validate_create(&body)?;
    // Read-only pre-checks in Node order; nothing is written
    // (display-id mint is the first write and stays unported).
    with_tenant(&s.db, t, ro(), |conn| {
        Box::pin(async move {
            let original: Option<(String, bool, Option<String>)> =
                sqlx::query_as(
                    r#"SELECT o.kind::text, o."trashedAt" IS NOT NULL,
                         os.name
                       FROM "Order" o
                       LEFT JOIN "OrderStatus" os ON os.id=o."statusId"
                         AND os.tenant_id=$1::uuid
                       WHERE o.tenant_id=$1::uuid AND o.id=$2 LIMIT 1"#,
                )
                .bind(t)
                .bind(&p1)
                .fetch_optional(&mut *conn)
                .await
                .map_err(repo::db_err)?;
            let (kind, _trashed, status_name) = match original {
                Some(o) if !o.1 => o,
                _ => return Err(ApiError::not_found("Order not found")),
            };
            if kind != "SALE" {
                return Err(ApiError::bad(
                    "An exchange can only be created from a sale order.",
                ));
            }
            if !matches!(
                status_name.as_deref(),
                Some("Shipping" | "Delivered" | "Partial" | "Return Pending")
            ) {
                return Err(ApiError::bad(format!(
                    "An exchange can only be created from an order in Shipping, Delivered, Partial or Return Pending status (current: {}).",
                    status_name.as_deref().unwrap_or("unknown")
                )));
            }
            if dto.items.is_empty() {
                return Err(ApiError::bad(
                    "Select at least one product for the exchange.",
                ));
            }
            if dto.mode == "PARTIAL" {
                let returning = dto.returning_items.as_deref().unwrap_or(&[]);
                if returning.is_empty() {
                    return Err(ApiError::bad(
                        "Select at least one returning item for a partial exchange.",
                    ));
                }
                // assertNoManualLines + returns.validateItemsInput
                // not reproduced (named gap); membership/qty caps:
                let lines: Vec<(Option<String>, Option<String>, i64)> =
                    sqlx::query_as(
                        r#"SELECT i."productId", i."variantId", i.quantity
                           FROM "OrderItem" i
                           WHERE i.tenant_id=$1::uuid AND i."orderId"=$2"#,
                    )
                    .bind(t)
                    .bind(&p1)
                    .fetch_all(&mut *conn)
                    .await
                    .map_err(repo::db_err)?;
                let mut ordered: HashMap<(String, String), i64> = HashMap::new();
                for (pid, vid, qty) in &lines {
                    if let Some(pid) = pid {
                        *ordered
                            .entry((pid.clone(), vid.clone().unwrap_or_default()))
                            .or_default() += qty;
                    }
                }
                if !ordered.is_empty() {
                    for line in returning {
                        let key = (
                            line.product_id.clone(),
                            line.variant_id.clone().unwrap_or_default(),
                        );
                        match ordered.get(&key) {
                            None => {
                                return Err(ApiError::bad(
                                    "A returning item is not part of the original order.",
                                ))
                            }
                            Some(&cap) if line.quantity > cap => {
                                return Err(ApiError::bad(format!(
                                    "Returning quantity ({}) exceeds the ordered quantity ({cap}).",
                                    line.quantity
                                )))
                            }
                            _ => {}
                        }
                    }
                }
            }
            // Product/variant availability gate.
            for line in &dto.items {
                let product: Option<(String, bool, String, i64, i64)> =
                    sqlx::query_as(
                        r#"SELECT p.name, p."manageStock",
                             p."availabilityMode"::text,
                             p."managedStockQuantity", p."reservedStock"
                           FROM "Product" p
                           WHERE p.tenant_id=$1::uuid AND p.id=$2 LIMIT 1"#,
                    )
                    .bind(t)
                    .bind(&line.product_id)
                    .fetch_optional(&mut *conn)
                    .await
                    .map_err(repo::db_err)?;
                let (name, manage_stock, mode, qty, reserved) = product
                    .ok_or_else(|| {
                        ApiError::bad("A selected product no longer exists.")
                    })?;
                let (mut m_qty, mut m_reserved) = (qty, reserved);
                if let Some(vid) = &line.variant_id {
                    let variant: Option<(i64, i64)> = sqlx::query_as(
                        r#"SELECT v."managedStockQuantity", v."reservedStock"
                           FROM "ProductVariant" v
                           WHERE v.tenant_id=$1::uuid AND v.id=$2
                             AND v."productId"=$3 LIMIT 1"#,
                    )
                    .bind(t)
                    .bind(vid)
                    .bind(&line.product_id)
                    .fetch_optional(&mut *conn)
                    .await
                    .map_err(repo::db_err)?;
                    let (vq, vr) = variant.ok_or_else(|| {
                        ApiError::bad(format!(
                            "A selected variant of \"{name}\" no longer exists."
                        ))
                    })?;
                    m_qty = vq;
                    m_reserved = vr;
                }
                if mode == "ALWAYS_OUT_OF_STOCK" {
                    return Err(ApiError::bad(format!(
                        "Product \"{name}\" is out of stock and cannot be ordered."
                    )));
                }
                if mode == "MANAGED_STOCK"
                    && manage_stock
                    && m_qty - m_reserved < line.quantity
                {
                    return Err(ApiError::bad(format!(
                        "Only {} unit(s) of \"{name}\" are in stock (requested {}).",
                        m_qty - m_reserved,
                        line.quantity
                    )));
                }
            }
            let subtotal: f64 = dto
                .items
                .iter()
                .map(|i| i.price * i.quantity as f64)
                .sum();
            if dto.discount_type == "flat" && dto.discount > subtotal {
                return Err(ApiError::bad(format!(
                    "Discount ({}) cannot exceed the order amount ({subtotal:.2}).",
                    js_num(dto.discount)
                )));
            }
            if let Some(confirmed) = dto.paid_confirmed {
                let paid: (Option<String>,) = sqlx::query_as(
                    r#"SELECT sum(p.amount)::text FROM "Payment" p
                       WHERE p.tenant_id=$1::uuid AND p."orderId"=$2
                         AND p.status::text='PAID'"#,
                )
                .bind(t)
                .bind(&p1)
                .fetch_one(&mut *conn)
                .await
                .map_err(repo::db_err)?;
                let recorded = money(&paid.0);
                if (confirmed - recorded).abs() > 0.005
                    && dto
                        .paid_adjustment_reason
                        .as_deref()
                        .unwrap_or("")
                        .trim()
                        .is_empty()
                {
                    return Err(ApiError::bad(format!(
                        "paidConfirmed ({}) differs from recorded payments ({}) — provide paidAdjustmentReason explaining the difference.",
                        js_num(confirmed),
                        js_num(recorded)
                    )));
                }
            }
            let _ = dto.shipping_charge;
            Ok::<_, ApiError>(())
        })
    })
    .await?;
    Err(ApiError::not_implemented(
        "not yet ported (exchange create money cascade: display-id mint + stock reserve/verify + settlement credit/refund/payment-transfer + Return(EXCHANGE) leg + original status/timeline)",
    ))
}
