//! Scanner resolver SQL (Node scanner-drizzle.repository.ts).
//! Only fields the previews consume; money ::text; tenant
//! predicate on every join. Order json shape feeds dto previews.
use super::dto::ApiError;
use ecomate_core::error::HttpError;
use serde_json::Value;
use sqlx::PgConnection;
use std::collections::HashMap;
use uuid::Uuid;

pub(super) fn db_err(e: sqlx::Error) -> ApiError {
    tracing::error!(error = %e, "scanner query failed");
    ApiError(HttpError::internal())
}

pub(super) fn escape_like(v: &str) -> String {
    let mut out = String::with_capacity(v.len());
    for c in v.chars() {
        if matches!(c, '\\' | '%' | '_') {
            out.push('\\');
        }
        out.push(c);
    }
    out
}

/// Order preview source json for alias `o`; $1 = tenant uuid.
const ORDER_JSON: &str = r#"jsonb_build_object(
 'id',o.id,'displayId',o."displayId",'kind',o.kind::text,
 'total',o.total::text,
 'customerFirstName',o."customerFirstName",
 'customerLastName',o."customerLastName",
 'customerPhone',o."customerPhone",
 'guestName',o."guestName",'guestPhone',o."guestPhone",
 'status',CASE WHEN os.id IS NULL THEN NULL ELSE
   jsonb_build_object('id',os.id,'name',os.name,
                      'nextStatuses',os."nextStatuses") END,
 'items',COALESCE((
   SELECT jsonb_agg(jsonb_build_object(
     'quantity',i.quantity,'productId',i."productId",
     'variantId',i."variantId",'price',i.price::text,
     'product',CASE WHEN p.id IS NULL THEN NULL ELSE
       jsonb_build_object('id',p.id,'name',p.name,'sku',p.sku,
                          'images',p.images) END,
     'variant',CASE WHEN v.id IS NULL THEN NULL ELSE
       jsonb_build_object('id',v.id,'sku',v.sku,'image',v.image,
         'images',v.images,'productId',v."productId",
         'product',CASE WHEN vp.id IS NULL THEN NULL ELSE
           jsonb_build_object('id',vp.id,'name',vp.name) END,
         'attributeValues',COALESCE((
           SELECT jsonb_agg(jsonb_build_object(
                    'attribute',a.name,'value',av.value)
                  ORDER BY pvav.id ASC)
           FROM "ProductVariantAttributeValue" pvav
           JOIN "AttributeValue" av
             ON av.id=pvav."attributeValueId" AND av.tenant_id=$1::uuid
           JOIN "Attribute" a
             ON a.id=av."attributeId" AND a.tenant_id=$1::uuid
           WHERE pvav.tenant_id=$1::uuid AND pvav."variantId"=v.id
         ),'[]'::jsonb)) END)
     ORDER BY i."createdAt" ASC, i.id ASC)
   FROM "OrderItem" i
   LEFT JOIN "Product" p ON p.id=i."productId" AND p.tenant_id=$1::uuid
   LEFT JOIN "ProductVariant" v
     ON v.id=i."variantId" AND v.tenant_id=$1::uuid
   LEFT JOIN "Product" vp ON vp.id=v."productId" AND vp.tenant_id=$1::uuid
   WHERE i.tenant_id=$1::uuid AND i."orderId"=o.id
 ),'[]'::jsonb))"#;

const ORDER_JOINS: &str = r#"LEFT JOIN "OrderStatus" os
  ON os.id=o."statusId" AND os.tenant_id=$1::uuid"#;

pub(super) async fn status_map(
    conn: &mut PgConnection,
    t: Uuid,
) -> Result<HashMap<String, String>, ApiError> {
    let rows: Vec<(String, String)> = sqlx::query_as(
        r#"SELECT id, name FROM "OrderStatus"
           WHERE tenant_id=$1::uuid ORDER BY id ASC"#,
    )
    .bind(t)
    .fetch_all(&mut *conn)
    .await
    .map_err(db_err)?;
    Ok(rows.into_iter().collect())
}

/// Order by displayId (case-insensitive exact) + its dispatches
/// (createdAt DESC, Node resolver include order).
pub(super) async fn order_with_dispatches(
    conn: &mut PgConnection,
    t: Uuid,
    identifier: &str,
) -> Result<Option<(Value, Vec<Value>)>, ApiError> {
    let sql = format!(
        r#"SELECT {ORDER_JSON} AS j FROM "Order" o {ORDER_JOINS}
           WHERE o.tenant_id=$1::uuid
             AND o."displayId" ILIKE $2 ESCAPE '\'
           LIMIT 1"#
    );
    let r: Option<(Value,)> = sqlx::query_as(sqlx::AssertSqlSafe(sql.as_str()))
        .bind(t)
        .bind(escape_like(identifier))
        .fetch_optional(&mut *conn)
        .await
        .map_err(db_err)?;
    let Some((order,)) = r else { return Ok(None) };
    let order_id = order
        .get("id")
        .and_then(|v| v.as_str())
        .unwrap_or_default()
        .to_string();
    let rows: Vec<(Value,)> = sqlx::query_as(
        r#"SELECT jsonb_build_object(
             'id',d.id,'courier',d.courier::text,
             'consignmentId',d."consignmentId",
             'trackingCode',d."trackingCode",
             'status',d.status::text,'orderId',d."orderId") AS j
           FROM "Dispatch" d
           WHERE d.tenant_id=$1::uuid AND d."orderId"=$2
           ORDER BY d."createdAt" DESC, d.id ASC"#,
    )
    .bind(t)
    .bind(&order_id)
    .fetch_all(&mut *conn)
    .await
    .map_err(db_err)?;
    // Dispatch previews read facts off the order row.
    let dispatches = rows
        .into_iter()
        .map(|(mut d,)| {
            if let Value::Object(ref mut o) = d {
                o.insert("order".into(), order.clone());
            }
            d
        })
        .collect();
    Ok(Some((order, dispatches)))
}

/// Dispatch candidates: exact consignment/tracking (ILIKE) plus,
/// when core >= 6 chars, contains-core; createdAt ASC take 20.
/// Caller re-filters to true normalized/core matches (Node).
pub(super) async fn dispatch_candidates(
    conn: &mut PgConnection,
    t: Uuid,
    identifier: &str,
    core: &str,
) -> Result<Vec<Value>, ApiError> {
    let exact = escape_like(identifier);
    let contains = if core.len() >= 6 {
        Some(format!("%{}%", escape_like(core)))
    } else {
        None
    };
    let sql = format!(
        r#"SELECT jsonb_build_object(
             'id',d.id,'courier',d.courier::text,
             'consignmentId',d."consignmentId",
             'trackingCode',d."trackingCode",
             'status',d.status::text,'orderId',d."orderId",
             'order',CASE WHEN o.id IS NULL THEN NULL
                          ELSE {ORDER_JSON} END) AS j
           FROM "Dispatch" d
           LEFT JOIN "Order" o ON o.id=d."orderId" AND o.tenant_id=$1::uuid
           {ORDER_JOINS}
           WHERE d.tenant_id=$1::uuid
             AND (d."consignmentId" ILIKE $2 ESCAPE '\'
                  OR d."trackingCode" ILIKE $2 ESCAPE '\'
                  OR ($3::text IS NOT NULL
                      AND (d."consignmentId" ILIKE $3 ESCAPE '\'
                           OR d."trackingCode" ILIKE $3 ESCAPE '\')))
           ORDER BY d."createdAt" ASC, d.id ASC
           LIMIT 20"#
    );
    let rows: Vec<(Value,)> = sqlx::query_as(sqlx::AssertSqlSafe(sql.as_str()))
        .bind(t)
        .bind(&exact)
        .bind(&contains)
        .fetch_all(&mut *conn)
        .await
        .map_err(db_err)?;
    Ok(rows.into_iter().map(|r| r.0).collect())
}
