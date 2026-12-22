//! RTN read SQL (Node rtn-drizzle.repository.ts: preview +
//! full findById spec; money ::text, dates ISO-ms-Z, enums
//! ::text) + create/finalize pre-tx gate reads. The money/
//! stock mutation closures ('rtn.create',
//! 'rtn.finalize-full-return', 'rtn.finalize-partial-damage'
//! — hold release, stock restore, damage settlement,
//! recognition, post-commit events/cache) are NOT ported:
//! handlers 501 naming the leg after Node-exact gates pass.
use super::dto::ApiError;
use ecomate_core::error::HttpError;
use serde_json::Value;
use sqlx::PgConnection;
use uuid::Uuid;

pub(super) fn db_err(e: sqlx::Error) -> ApiError {
    tracing::error!(error = %e, "rtn query failed");
    ApiError(HttpError::internal())
}

const ORDER_JSON: &str = r#"jsonb_build_object('tenantId',o.tenant_id,'id',o."id",'displayId',o."displayId",'kind',o."kind"::text,'returnOfOrderId',o."returnOfOrderId",'exchangeOfOrderId',o."exchangeOfOrderId",'exchangeScope',o."exchangeScope",'returnedAt',CASE WHEN o."returnedAt" IS NULL THEN NULL ELSE to_char(o."returnedAt",'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') END,'firstDeliveredAt',CASE WHEN o."firstDeliveredAt" IS NULL THEN NULL ELSE to_char(o."firstDeliveredAt",'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') END,'revenueDate',CASE WHEN o."revenueDate" IS NULL THEN NULL ELSE to_char(o."revenueDate",'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') END,'revenueDateSource',o."revenueDateSource",'stockRestored',o."stockRestored",'customerId',o."customerId",'statusId',o."statusId",'subtotal',o."subtotal"::text,'shippingCharge',o."shippingCharge"::text,'discount',o."discount"::text,'discountType',o."discountType",'autoDiscount',o."autoDiscount"::text,'autoDiscountBreakdown',o."autoDiscountBreakdown",'total',o."total"::text,'shippingAddress',o."shippingAddress",'billingAddress',o."billingAddress",'customerNotes',o."customerNotes",'officeNotes',o."officeNotes",'courierService',o."courierService"::text,'courierConsignmentId',o."courierConsignmentId",'courierTrackingCode',o."courierTrackingCode",'courierStatus',o."courierStatus",'assignedToId',o."assignedToId",'assignedAt',CASE WHEN o."assignedAt" IS NULL THEN NULL ELSE to_char(o."assignedAt",'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') END,'timeline',o."timeline",'createdAt',CASE WHEN o."createdAt" IS NULL THEN NULL ELSE to_char(o."createdAt",'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') END,'updatedAt',CASE WHEN o."updatedAt" IS NULL THEN NULL ELSE to_char(o."updatedAt",'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') END,'guestName',o."guestName",'guestPhone',o."guestPhone",'secondaryPhone',o."secondaryPhone",'customerEmail',o."customerEmail",'customerPhone',o."customerPhone",'customerFirstName',o."customerFirstName",'customerLastName',o."customerLastName",'customerCity',o."customerCity",'customerState',o."customerState",'customerZip',o."customerZip",'customerCountry',o."customerCountry",'paymentOptionType',o."paymentOptionType"::text,'source',o."source"::text,'salesChannel',o."salesChannel"::text,'sourcePlatform',o."sourcePlatform",'sourceType',o."sourceType",'sourceEntity',o."sourceEntity",'channel',o."channel"::text,'channelEntity',o."channelEntity",'sourceSlug',o."sourceSlug",'acquisitionType',o."acquisitionType"::text,'channelMappedAt',CASE WHEN o."channelMappedAt" IS NULL THEN NULL ELSE to_char(o."channelMappedAt",'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') END,'posSessionId',o."posSessionId",'idempotencyKey',o."idempotencyKey",'paymentStatus',o."paymentStatus"::text,'paymentProof',o."paymentProof",'partialAmount',o."partialAmount"::text,'viewToken',o."viewToken",'trackingSessionId',o."trackingSessionId",'selectedShippingOptionId',o."selectedShippingOptionId",'shippingChargeOverridden',o."shippingChargeOverridden",'shippingCost',o."shippingCost"::text,'shippingCostSource',o."shippingCostSource",'trashedAt',CASE WHEN o."trashedAt" IS NULL THEN NULL ELSE to_char(o."trashedAt",'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') END,'exchangedCreditAmount',o."exchangedCreditAmount"::text,'settlementStatus',o."settlementStatus",'settlementDelta',o."settlementDelta"::text,'settlementSettledAt',CASE WHEN o."settlementSettledAt" IS NULL THEN NULL ELSE to_char(o."settlementSettledAt",'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') END,'ipAddress',o."ipAddress",'userAgent',o."userAgent",'attribution',o."attribution",'salesChannelType',o."salesChannelType"::text,'showroomId',o."showroomId",'marketingChannel',o."marketingChannel"::text,'storeId',o."storeId",'externalOrderId',o."externalOrderId",'ingestFlags',o."ingestFlags",'storeMetadata',o."storeMetadata")"#;
const ITEM_JSON: &str = r#"jsonb_build_object('tenantId',oi.tenant_id,'id',oi."id",'orderId',oi."orderId",'productId',oi."productId",'variantId',oi."variantId",'comboId',oi."comboId",'comboSelection',oi."comboSelection",'customization',oi."customization",'addonAmount',oi."addonAmount"::text,'addonCostAmount',oi."addonCostAmount"::text,'quantity',oi."quantity",'price',oi."price"::text,'costSnapshot',oi."costSnapshot"::text,'costType',oi."costType",'isManual',oi."isManual",'manualName',oi."manualName",'skuSnapshot',oi."skuSnapshot",'managedStockReserved',oi."managedStockReserved",'managedStockDeducted',oi."managedStockDeducted",'sourceWarehouseId',oi."sourceWarehouseId",'sourceOrderItemId',oi."sourceOrderItemId",'createdAt',CASE WHEN oi."createdAt" IS NULL THEN NULL ELSE to_char(oi."createdAt",'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') END)"#;
const STATUS_JSON: &str = r#"jsonb_build_object('tenantId',s.tenant_id,'id',s."id",'name',s."name",'color',s."color",'nextStatuses',s."nextStatuses",'isInitial',s."isInitial",'isFinal',s."isFinal",'sortOrder',s."sortOrder",'createdAt',CASE WHEN s."createdAt" IS NULL THEN NULL ELSE to_char(s."createdAt",'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') END)"#;
const PRODUCT_JSON: &str =
    r#"jsonb_build_object('id',p."id",'name',p."name",'sku',p."sku",'images',p."images")"#;
const VARIANT_JSON: &str = r#"jsonb_build_object('id',v."id",'sku',v."sku")"#;
const COMBO_JSON: &str = r#"jsonb_build_object('id',c."id",'name',c."name")"#;

const PREVIEW: &str = r#"jsonb_build_object('id',o.id,
  'displayId',o."displayId",'status',s.name,
  'itemCount',(SELECT count(*)::bigint FROM "OrderItem" oi
               WHERE oi.tenant_id=$1::uuid AND oi."orderId"=o.id))"#;

pub(super) async fn preview_open(
    conn: &mut PgConnection,
    t: Uuid,
    original_id: &str,
) -> Result<Option<Value>, ApiError> {
    let sql = format!(
        r#"SELECT {PREVIEW} AS j FROM "Order" o
           JOIN "OrderStatus" s ON s.id=o."statusId" AND s.tenant_id=$1::uuid
           WHERE o.tenant_id=$1::uuid AND o."returnOfOrderId"=$2
             AND o."returnedAt" IS NULL
           ORDER BY o."createdAt" DESC,o.id DESC LIMIT 1"#
    );
    let r: Option<(Value,)> = sqlx::query_as(sqlx::AssertSqlSafe(sql.as_str()))
        .bind(t)
        .bind(original_id)
        .fetch_optional(&mut *conn)
        .await
        .map_err(db_err)?;
    Ok(r.map(|x| x.0))
}

pub(super) async fn preview_all(
    conn: &mut PgConnection,
    t: Uuid,
    original_id: &str,
) -> Result<Vec<Value>, ApiError> {
    let sql = format!(
        r#"SELECT {PREVIEW} || jsonb_build_object(
             'createdAt',to_char(o."createdAt",'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
             'isOpen',o."returnedAt" IS NULL) AS j
           FROM "Order" o
           JOIN "OrderStatus" s ON s.id=o."statusId" AND s.tenant_id=$1::uuid
           WHERE o.tenant_id=$1::uuid AND o."returnOfOrderId"=$2
           ORDER BY o."createdAt" DESC,o.id DESC"#
    );
    let rows: Vec<(Value,)> = sqlx::query_as(sqlx::AssertSqlSafe(sql.as_str()))
        .bind(t)
        .bind(original_id)
        .fetch_all(&mut *conn)
        .await
        .map_err(db_err)?;
    Ok(rows.into_iter().map(|r| r.0).collect())
}

pub(super) async fn find_by_id(
    conn: &mut PgConnection,
    t: Uuid,
    id: &str,
) -> Result<Option<Value>, ApiError> {
    let order_ro = ORDER_JSON.replace("o.", "ro.");
    let status_rs = STATUS_JSON.replace("s.", "rs.");
    let sql = format!(
        r#"SELECT {ORDER_JSON} || jsonb_build_object(
             'status',CASE WHEN s.id IS NULL THEN NULL ELSE {STATUS_JSON} END,
             'returnOfOrder',CASE WHEN ro.id IS NULL THEN NULL
               ELSE {order_ro} || jsonb_build_object(
                 'status',CASE WHEN rs.id IS NULL THEN NULL
                               ELSE {status_rs} END) END,
             'items',COALESCE((SELECT jsonb_agg(item ORDER BY ord, iid)
               FROM (SELECT {ITEM_JSON} || jsonb_build_object(
                       'product',CASE WHEN p.id IS NULL THEN NULL
                                      ELSE {PRODUCT_JSON} END,
                       'variant',CASE WHEN v.id IS NULL THEN NULL
                                      ELSE {VARIANT_JSON} END,
                       'combo',CASE WHEN c.id IS NULL THEN NULL
                                    ELSE {COMBO_JSON} END) AS item,
                     oi."createdAt" AS ord, oi.id AS iid
                     FROM "OrderItem" oi
                     LEFT JOIN "Product" p ON p.id=oi."productId"
                       AND p.tenant_id=$1::uuid
                     LEFT JOIN "ProductVariant" v ON v.id=oi."variantId"
                       AND v.tenant_id=$1::uuid
                     LEFT JOIN "Combo" c ON c.id=oi."comboId"
                       AND c.tenant_id=$1::uuid
                     WHERE oi.tenant_id=$1::uuid AND oi."orderId"=o.id) sub),
               '[]'::jsonb)) AS j
           FROM "Order" o
           LEFT JOIN "OrderStatus" s ON s.id=o."statusId" AND s.tenant_id=$1::uuid
           LEFT JOIN "Order" ro ON ro.id=o."returnOfOrderId" AND ro.tenant_id=$1::uuid
           LEFT JOIN "OrderStatus" rs ON rs.id=ro."statusId" AND rs.tenant_id=$1::uuid
           WHERE o.tenant_id=$1::uuid AND o.id=$2 LIMIT 1"#
    );
    let r: Option<(Value,)> = sqlx::query_as(sqlx::AssertSqlSafe(sql.as_str()))
        .bind(t)
        .bind(id)
        .fetch_optional(&mut *conn)
        .await
        .map_err(db_err)?;
    Ok(r.map(|x| x.0))
}

/// Create pre-tx read: original + status + items (+product name).
pub(super) async fn original_for_create(
    conn: &mut PgConnection,
    t: Uuid,
    id: &str,
) -> Result<Option<Value>, ApiError> {
    let r: Option<(Value,)> = sqlx::query_as(
        r#"SELECT jsonb_build_object('id',o.id,'displayId',o."displayId",
             'kind',o.kind::text,'trashed',o."trashedAt" IS NOT NULL,
             'statusName',s.name,
             'shippingCharge',o."shippingCharge"::text,
             'discount',o.discount::text,'discountType',o."discountType",
             'items',COALESCE((SELECT jsonb_agg(x ORDER BY ord,iid)
               FROM (SELECT jsonb_build_object('id',oi.id,
                       'quantity',oi.quantity,'price',oi.price::text,
                       'productName',p.name) AS x,
                     oi."createdAt" AS ord, oi.id AS iid
                     FROM "OrderItem" oi
                     LEFT JOIN "Product" p ON p.id=oi."productId"
                       AND p.tenant_id=$1::uuid
                     WHERE oi.tenant_id=$1::uuid AND oi."orderId"=o.id) sub),
               '[]'::jsonb)) AS j
           FROM "Order" o
           LEFT JOIN "OrderStatus" s ON s.id=o."statusId" AND s.tenant_id=$1::uuid
           WHERE o.tenant_id=$1::uuid AND o.id=$2 LIMIT 1"#,
    )
    .bind(t)
    .bind(id)
    .fetch_optional(&mut *conn)
    .await
    .map_err(db_err)?;
    Ok(r.map(|x| x.0))
}

/// Finalize pre-tx reads: dispatch, its order, latest RTN.
pub(super) async fn finalize_gate_rows(
    conn: &mut PgConnection,
    t: Uuid,
    dispatch_id: &str,
) -> Result<Option<Value>, ApiError> {
    let r: Option<(Value,)> = sqlx::query_as(
        r#"SELECT jsonb_build_object(
             'dispatch',jsonb_build_object('id',d.id,'orderId',d."orderId",
               'consignmentId',d."consignmentId",'courier',d.courier::text,
               'status',d.status::text),
             'order',CASE WHEN o.id IS NULL THEN NULL ELSE
               jsonb_build_object('id',o.id,'displayId',o."displayId",
                 'kind',o.kind::text,'trashed',o."trashedAt" IS NOT NULL,
                 'statusName',s.name) END,
             'rtn',(SELECT jsonb_build_object('id',r.id,
                      'displayId',r."displayId",'statusName',rs.name)
                    FROM "Order" r
                    LEFT JOIN "OrderStatus" rs ON rs.id=r."statusId"
                      AND rs.tenant_id=$1::uuid
                    WHERE r.tenant_id=$1::uuid
                      AND r."returnOfOrderId"=o.id
                    ORDER BY r."createdAt" DESC,r.id DESC LIMIT 1)) AS j
           FROM "Dispatch" d
           LEFT JOIN "Order" o ON o.id=d."orderId" AND o.tenant_id=$1::uuid
           LEFT JOIN "OrderStatus" s ON s.id=o."statusId" AND s.tenant_id=$1::uuid
           WHERE d.tenant_id=$1::uuid AND d.id=$2 LIMIT 1"#,
    )
    .bind(t)
    .bind(dispatch_id)
    .fetch_optional(&mut *conn)
    .await
    .map_err(db_err)?;
    Ok(r.map(|x| x.0))
}
