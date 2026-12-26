//! Shipment SQL (Node shipment-drizzle.repository.ts).
//! Include shape: shipment + order (82 scalars, money ::text,
//! dates wall-clock UTC ms-Z, enums ::text) + customer
//! {id,name,email,phone} + items (22 scalars) + product
//! {id,name,images}. Tenant predicate on every join.
use super::dto::ApiError;
use ecomate_core::error::HttpError;
use serde_json::Value;
use sqlx::PgConnection;
use uuid::Uuid;

pub(super) fn db_err(e: sqlx::Error) -> ApiError {
    tracing::error!(error = %e, "shipment query failed");
    ApiError(HttpError::internal())
}

const SHIPMENT_JSON: &str = r#"jsonb_build_object('tenantId',s.tenant_id, 'id',s."id", 'orderId',s."orderId", 'trackingNo',s."trackingNo", 'courier',s."courier", 'status',s."status", 'createdAt',to_char(s."createdAt",'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'), 'updatedAt',to_char(s."updatedAt",'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))"#;

// Merged pair of objects: 82 scalars in one call would be 164
// arguments, over Postgres' 100-argument function cap.
const ORDER_JSON: &str = r#"(jsonb_build_object('tenantId',o.tenant_id, 'id',o."id", 'displayId',o."displayId", 'kind',o."kind"::text, 'returnOfOrderId',o."returnOfOrderId", 'exchangeOfOrderId',o."exchangeOfOrderId", 'exchangeScope',o."exchangeScope", 'returnedAt',CASE WHEN o."returnedAt" IS NULL THEN NULL ELSE to_char(o."returnedAt",'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') END, 'firstDeliveredAt',CASE WHEN o."firstDeliveredAt" IS NULL THEN NULL ELSE to_char(o."firstDeliveredAt",'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') END, 'revenueDate',CASE WHEN o."revenueDate" IS NULL THEN NULL ELSE to_char(o."revenueDate",'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') END, 'revenueDateSource',o."revenueDateSource", 'stockRestored',o."stockRestored", 'customerId',o."customerId", 'statusId',o."statusId", 'subtotal',o."subtotal"::text, 'shippingCharge',o."shippingCharge"::text, 'discount',o."discount"::text, 'discountType',o."discountType", 'autoDiscount',o."autoDiscount"::text, 'autoDiscountBreakdown',o."autoDiscountBreakdown", 'total',o."total"::text, 'shippingAddress',o."shippingAddress", 'billingAddress',o."billingAddress", 'customerNotes',o."customerNotes", 'officeNotes',o."officeNotes", 'courierService',o."courierService"::text, 'courierConsignmentId',o."courierConsignmentId", 'courierTrackingCode',o."courierTrackingCode", 'courierStatus',o."courierStatus", 'assignedToId',o."assignedToId", 'assignedAt',CASE WHEN o."assignedAt" IS NULL THEN NULL ELSE to_char(o."assignedAt",'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') END, 'timeline',o."timeline", 'createdAt',to_char(o."createdAt",'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'), 'updatedAt',to_char(o."updatedAt",'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'), 'guestName',o."guestName", 'guestPhone',o."guestPhone", 'secondaryPhone',o."secondaryPhone", 'customerEmail',o."customerEmail", 'customerPhone',o."customerPhone", 'customerFirstName',o."customerFirstName", 'customerLastName',o."customerLastName", 'customerCity',o."customerCity", 'customerState',o."customerState", 'customerZip',o."customerZip", 'customerCountry',o."customerCountry") || jsonb_build_object('paymentOptionType',o."paymentOptionType"::text, 'source',o."source"::text, 'salesChannel',o."salesChannel"::text, 'sourcePlatform',o."sourcePlatform", 'sourceType',o."sourceType", 'sourceEntity',o."sourceEntity", 'channel',o."channel"::text, 'channelEntity',o."channelEntity", 'sourceSlug',o."sourceSlug", 'acquisitionType',o."acquisitionType"::text, 'channelMappedAt',CASE WHEN o."channelMappedAt" IS NULL THEN NULL ELSE to_char(o."channelMappedAt",'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') END, 'posSessionId',o."posSessionId", 'idempotencyKey',o."idempotencyKey", 'paymentStatus',o."paymentStatus"::text, 'paymentProof',o."paymentProof", 'partialAmount',o."partialAmount"::text, 'viewToken',o."viewToken", 'trackingSessionId',o."trackingSessionId", 'selectedShippingOptionId',o."selectedShippingOptionId", 'shippingChargeOverridden',o."shippingChargeOverridden", 'shippingCost',o."shippingCost"::text, 'shippingCostSource',o."shippingCostSource", 'trashedAt',CASE WHEN o."trashedAt" IS NULL THEN NULL ELSE to_char(o."trashedAt",'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') END, 'exchangedCreditAmount',o."exchangedCreditAmount"::text, 'settlementStatus',o."settlementStatus", 'settlementDelta',o."settlementDelta"::text, 'settlementSettledAt',CASE WHEN o."settlementSettledAt" IS NULL THEN NULL ELSE to_char(o."settlementSettledAt",'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') END, 'ipAddress',o."ipAddress", 'userAgent',o."userAgent", 'attribution',o."attribution", 'salesChannelType',o."salesChannelType"::text, 'showroomId',o."showroomId", 'marketingChannel',o."marketingChannel"::text, 'storeId',o."storeId", 'externalOrderId',o."externalOrderId", 'ingestFlags',o."ingestFlags", 'storeMetadata',o."storeMetadata"))"#;

const ITEM_JSON: &str = r#"jsonb_build_object('tenantId',i.tenant_id, 'id',i."id", 'orderId',i."orderId", 'productId',i."productId", 'variantId',i."variantId", 'comboId',i."comboId", 'comboSelection',i."comboSelection", 'customization',i."customization", 'addonAmount',i."addonAmount"::text, 'addonCostAmount',i."addonCostAmount"::text, 'quantity',i."quantity", 'price',i."price"::text, 'costSnapshot',i."costSnapshot"::text, 'costType',i."costType", 'isManual',i."isManual", 'manualName',i."manualName", 'skuSnapshot',i."skuSnapshot", 'managedStockReserved',i."managedStockReserved", 'managedStockDeducted',i."managedStockDeducted", 'sourceWarehouseId',i."sourceWarehouseId", 'sourceOrderItemId',i."sourceOrderItemId", 'createdAt',to_char(i."createdAt",'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))"#;

/// Shipment json with hydrated `order` (null when the order row
/// is not visible to this tenant, Node drizzle-repo parity).
/// $1 must be the tenant uuid in the enclosing query.
pub(super) fn hydrated_json() -> String {
    format!(
        r#"{SHIPMENT_JSON} || jsonb_build_object('order', (
          SELECT {ORDER_JSON} || jsonb_build_object(
            'customer', CASE WHEN c.id IS NULL THEN NULL ELSE
              jsonb_build_object('id',c.id,'name',c.name,
                                 'email',c.email,'phone',c.phone) END,
            'items', COALESCE((
              SELECT jsonb_agg({ITEM_JSON} || jsonb_build_object(
                       'product', CASE WHEN p.id IS NULL THEN NULL ELSE
                         jsonb_build_object('id',p.id,'name',p.name,
                                            'images',p.images) END)
                     ORDER BY i.id ASC)
              FROM "OrderItem" i
              LEFT JOIN "Product" p ON p.id=i."productId"
                AND p.tenant_id=$1::uuid
              WHERE i.tenant_id=$1::uuid AND i."orderId"=o.id
            ), '[]'::jsonb))
          FROM "Order" o
          LEFT JOIN "CustomerProfile" c ON c.id=o."customerId"
            AND c.tenant_id=$1::uuid
          WHERE o.tenant_id=$1::uuid AND o.id=s."orderId"
        ))"#
    )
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

pub(super) async fn hydrate_by_id(
    conn: &mut PgConnection,
    t: Uuid,
    id: &str,
) -> Result<Option<Value>, ApiError> {
    let sql = format!(
        r#"SELECT {} AS j FROM "Shipment" s
           WHERE s.tenant_id=$1::uuid AND s.id=$2 LIMIT 1"#,
        hydrated_json()
    );
    let r: Option<(Value,)> = sqlx::query_as(sqlx::AssertSqlSafe(sql.as_str()))
        .bind(t)
        .bind(id)
        .fetch_optional(&mut *conn)
        .await
        .map_err(db_err)?;
    Ok(r.map(|x| x.0))
}
