//! Return SQL (Node returns-drizzle.repository.ts list/get/update).
use super::dto::ApiError;
use ecomate_core::error::HttpError;
use serde_json::{Value, json};
use sqlx::PgConnection;
use uuid::Uuid;

pub(super) fn db_err(e: sqlx::Error) -> ApiError {
    tracing::error!(error = %e, "returns query failed");
    ApiError(HttpError::internal())
}

pub(super) const RETURN_JSON: &str = r#"jsonb_build_object(
 'tenantId',r.tenant_id,'id',r.id,'orderId',r."orderId",
 'displayId',r."displayId",'type',r.type::text,'status',r.status::text,
 'items',r.items,'reason',r.reason,'source',r.source::text,
 'courier',r.courier,'createdBy',r."createdBy",
 'courierReturnId',r."courierReturnId",'courierStatus',r."courierStatus",
 'stockReconciled',r."stockReconciled",
 'stockReconciledAt',CASE WHEN r."stockReconciledAt" IS NULL THEN NULL
   ELSE to_char(r."stockReconciledAt",'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') END,
 'receivedAt',CASE WHEN r."receivedAt" IS NULL THEN NULL
   ELSE to_char(r."receivedAt",'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') END,
 'receivedById',r."receivedById",'refundId',r."refundId",
 'exchangeOrderId',r."exchangeOrderId",
 'createdAt',to_char(r."createdAt",'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
 'updatedAt',to_char(r."updatedAt",'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))"#;

/// Node orderItemsFor: orderId -> items with product/variant includes.
pub(super) async fn order_items(
    conn: &mut PgConnection,
    t: Uuid,
    order_ids: &[String],
) -> Result<std::collections::HashMap<String, Vec<Value>>, ApiError> {
    let mut by_order: std::collections::HashMap<String, Vec<Value>> = Default::default();
    if order_ids.is_empty() {
        return Ok(by_order);
    }
    let rows: Vec<(String, Value)> = sqlx::query_as(
        r#"SELECT oi."orderId",
             jsonb_build_object(
               'productId',oi."productId",'variantId',oi."variantId",
               'quantity',oi.quantity,'price',trim_scale(oi.price)::text,
               'product',CASE WHEN p.id IS NULL THEN NULL ELSE
                 jsonb_build_object('id',p.id,'name',p.name,'sku',p.sku,
                   'images',p.images) END,
               'variant',CASE WHEN v.id IS NULL THEN NULL ELSE
                 jsonb_build_object('id',v.id,'sku',v.sku,'image',v.image,
                   'images',v.images,
                   'attributeValues',COALESCE((
                     SELECT jsonb_agg(jsonb_build_object('attributeValue',
                       jsonb_build_object('value',av.value,'hexCode',av."hexCode",
                         'attribute',jsonb_build_object('name',a.name)))
                       ORDER BY pv.id)
                     FROM "ProductVariantAttributeValue" pv
                     JOIN "AttributeValue" av ON av.id=pv."attributeValueId"
                       AND av.tenant_id=$1::uuid
                     JOIN "Attribute" a ON a.id=av."attributeId"
                       AND a.tenant_id=$1::uuid
                     WHERE pv.tenant_id=$1::uuid AND pv."variantId"=v.id),
                     '[]'::jsonb)) END) AS j
           FROM "OrderItem" oi
           LEFT JOIN "Product" p ON p.id=oi."productId" AND p.tenant_id=$1::uuid
           LEFT JOIN "ProductVariant" v ON v.id=oi."variantId" AND v.tenant_id=$1::uuid
           WHERE oi.tenant_id=$1::uuid AND oi."orderId" = ANY($2::text[])
           ORDER BY oi.id ASC"#,
    )
    .bind(t)
    .bind(order_ids)
    .fetch_all(&mut *conn)
    .await
    .map_err(db_err)?;
    for (order_id, item) in rows {
        by_order.entry(order_id).or_default().push(item);
    }
    Ok(by_order)
}

pub(super) async fn received_by(
    conn: &mut PgConnection,
    t: Uuid,
    ids: &[String],
) -> Result<std::collections::HashMap<String, Value>, ApiError> {
    let mut map = std::collections::HashMap::new();
    if ids.is_empty() {
        return Ok(map);
    }
    let rows: Vec<(String, Value)> = sqlx::query_as(
        r#"SELECT id, jsonb_build_object('id',id,'firstName',"firstName",
             'lastName',"lastName",'email',email) AS j
           FROM "User" WHERE tenant_id=$1::uuid AND id = ANY($2::text[])"#,
    )
    .bind(t)
    .bind(ids)
    .fetch_all(&mut *conn)
    .await
    .map_err(db_err)?;
    for (id, v) in rows {
        map.insert(id, v);
    }
    Ok(map)
}

pub(super) fn attach(
    mut row: Value,
    received: &std::collections::HashMap<String, Value>,
    items: &std::collections::HashMap<String, Vec<Value>>,
) -> Value {
    let received_by_id = row["receivedById"].as_str().map(str::to_string);
    row["receivedBy"] = received_by_id
        .as_ref()
        .and_then(|id| received.get(id).cloned())
        .unwrap_or(Value::Null);
    if row["order"].is_object() {
        let order_id = row["orderId"].as_str().unwrap_or_default().to_string();
        row["order"]["items"] = json!(items.get(&order_id).cloned().unwrap_or_default());
    }
    row
}
