//! Dispatch SQL (Node dispatch-drizzle.repository.ts read cluster).
use super::dto::{ApiError, DispatchQuery};
use ecomate_core::error::HttpError;
use serde_json::Value;
pub(super) fn db_err(e: sqlx::Error) -> ApiError {
    tracing::error!(error=%e,"dispatch query failed");
    ApiError(HttpError::internal())
}
pub(super) const COLS: &str = r#"jsonb_build_object('tenantId',d.tenant_id,'id',d.id,'orderId',d."orderId",'courier',d.courier::text,'courierInvoiceRef',d."courierInvoiceRef",'consignmentId',d."consignmentId",'trackingCode',d."trackingCode",'trackingUrl',d."trackingUrl",'status',d.status::text,'courierStatus',d."courierStatus",'courierStatusAt',d."courierStatusAt",'courierAmount',d."courierAmount"::text,'courierCancelRef',d."courierCancelRef",'courierCancelAt',d."courierCancelAt",'courierCancelResponse',d."courierCancelResponse",'courierCancelMode',d."courierCancelMode"::text,'panelCancelConfirmedAt',d."panelCancelConfirmedAt",'panelCancelConfirmedBy',d."panelCancelConfirmedBy",'credentialSetId',d."credentialSetId",'courierStoreShopId',d."courierStoreShopId",'lastSyncedAt',d."lastSyncedAt",'handedOverAt',d."handedOverAt",'pickedUpAt',d."pickedUpAt",'deliveredAt',d."deliveredAt",'productMapping',d."productMapping",'notes',d.notes,'flaggedAt',d."flaggedAt",'createdAt',d."createdAt",'updatedAt',d."updatedAt",
 'order',CASE WHEN o.id IS NULL THEN NULL ELSE jsonb_build_object('id',o.id,'displayId',o."displayId",'total',o.total::text,'guestName',o."guestName",'guestPhone',o."guestPhone",'courierStatus',o."courierStatus") END)"#;
pub(super) const JOINS: &str = r#"LEFT JOIN "Order" o ON o.id=d."orderId" AND o.tenant_id=$1 LEFT JOIN "CustomerProfile" cp ON cp.id=o."customerId" AND cp.tenant_id=$1"#;
/// Shared WHERE with binds $2..$7 (NULL = no predicate); facet drops courier/status.
pub(super) const WHERE: &str = r#"d.tenant_id=$1
 AND (CASE WHEN $2 THEN d."orderId" IS NULL WHEN $3::text IS NOT NULL THEN d."orderId"=$3 ELSE TRUE END)
 AND ($4::text IS NULL OR d.courier=$4::"CourierService") AND ($5::text IS NULL OR d.status=$5::"DispatchStatus")
 AND ($6::text IS NULL OR d."consignmentId" ILIKE $6 ESCAPE '\' OR d."trackingCode" ILIKE $6 ESCAPE '\' OR o."displayId" ILIKE $6 ESCAPE '\' OR o."guestPhone" ILIKE $6 ESCAPE '\' OR cp.phone ILIKE $6 ESCAPE '\')
 AND ($7::timestamptz IS NULL OR d."createdAt">=($7 AT TIME ZONE 'UTC'))
 AND ($8::timestamptz IS NULL OR d."createdAt"<=($8 AT TIME ZONE 'UTC'))"#;
pub(super) type Binds = (
    bool,
    Option<String>,
    Option<String>,
    Option<String>,
    Option<String>,
    Option<String>,
    Option<String>,
);
pub(super) fn binds(q: &DispatchQuery, facet: bool) -> Binds {
    let pat = q.search.as_ref().map(|s| {
        format!(
            "%{}%",
            s.replace('\\', "\\\\")
                .replace('%', "\\%")
                .replace('_', "\\_")
        )
    });
    (
        q.unmatched.as_deref() == Some("true"),
        q.order_id.clone(),
        if facet { None } else { q.courier.clone() },
        if facet { None } else { q.status.clone() },
        pat,
        q.start_date.clone(),
        q.end_date.clone(),
    )
}
pub(super) fn facet_obj(rows: Vec<(String, i64)>) -> Value {
    Value::Object(rows.into_iter().map(|(k, v)| (k, Value::from(v))).collect())
}
