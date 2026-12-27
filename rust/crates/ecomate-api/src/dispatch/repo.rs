//! Dispatch SQL (Node dispatch-drizzle.repository.ts read cluster).
use super::dto::{ApiError, DispatchQuery};
use ecomate_core::error::HttpError;
use serde_json::Value;
pub(super) fn db_err(e: sqlx::Error) -> ApiError {
    tracing::error!(error=%e,"dispatch query failed");
    ApiError(HttpError::internal())
}
pub(super) const COLS: &str = r#"jsonb_build_object('tenantId',d.tenant_id,'id',d.id,'orderId',d."orderId",'courier',d.courier::text,'courierInvoiceRef',d."courierInvoiceRef",'consignmentId',d."consignmentId",'trackingCode',d."trackingCode",'trackingUrl',d."trackingUrl",'status',d.status::text,'courierStatus',d."courierStatus",'courierStatusAt',d."courierStatusAt",'courierAmount',d."courierAmount"::text,'courierCancelRef',d."courierCancelRef",'courierCancelAt',d."courierCancelAt",'courierCancelResponse',d."courierCancelResponse",'courierCancelMode',d."courierCancelMode"::text,'panelCancelConfirmedAt',d."panelCancelConfirmedAt",'panelCancelConfirmedBy',d."panelCancelConfirmedBy",'panelCancelPending',(d."courierCancelMode"::text='MANUAL' AND d."panelCancelConfirmedAt" IS NULL),'credentialSetId',d."credentialSetId",'courierStoreShopId',d."courierStoreShopId",'lastSyncedAt',d."lastSyncedAt",'handedOverAt',d."handedOverAt",'pickedUpAt',d."pickedUpAt",'deliveredAt',d."deliveredAt",'productMapping',d."productMapping",'notes',d.notes,'flaggedAt',d."flaggedAt",'createdAt',d."createdAt",'updatedAt',d."updatedAt",
 'order',CASE WHEN o.id IS NULL THEN NULL ELSE jsonb_build_object('id',o.id,'displayId',o."displayId",'total',o.total::text,'guestName',o."guestName",'guestPhone',o."guestPhone",'courierStatus',o."courierStatus") END)"#;
pub(super) const JOINS: &str = r#"LEFT JOIN "Order" o ON o.id=d."orderId" AND o.tenant_id=$1 LEFT JOIN "CustomerProfile" cp ON cp.id=o."customerId" AND cp.tenant_id=$1"#;
/// Shared WHERE with binds $2..$8 (NULL = no predicate); facet drops courier/status.
/// Every bind is pinned `::text` at its NULL check: the Rust binds are
/// Option<String>, and an unpinned `$7::timestamptz` made Postgres infer a
/// timestamptz parameter for a text bind — list AND metrics (the two
/// consumers of this WHERE) 500'd while other dispatch reads worked.
pub(super) const WHERE: &str = r#"d.tenant_id=$1
 AND (CASE WHEN $2 THEN d."orderId" IS NULL WHEN $3::text IS NOT NULL THEN d."orderId"=$3::text ELSE TRUE END)
 AND ($4::text IS NULL OR d.courier::text=$4) AND ($5::text IS NULL OR d.status::text=$5)
 AND ($6::text IS NULL OR d."consignmentId" ILIKE $6 ESCAPE '\' OR d."trackingCode" ILIKE $6 ESCAPE '\' OR o."displayId" ILIKE $6 ESCAPE '\' OR o."guestPhone" ILIKE $6 ESCAPE '\' OR cp.phone ILIKE $6 ESCAPE '\')
 AND ($7::text IS NULL OR d."createdAt">=($7::timestamptz AT TIME ZONE 'UTC'))
 AND ($8::text IS NULL OR d."createdAt"<=($8::timestamptz AT TIME ZONE 'UTC'))"#;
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

/// Filter dates reach a ::timestamptz cast; an unparseable value
/// raised PG 22007 -> raw 500. Accept ISO date/datetime prefixes
/// only; handlers answer 400 otherwise.
pub(super) fn valid_filter_date(v: &str) -> bool {
    let b = v.as_bytes();
    b.len() >= 10
        && b[4] == b'-'
        && b[7] == b'-'
        && b[..4].iter().all(u8::is_ascii_digit)
        && b[5..7].iter().all(u8::is_ascii_digit)
        && b[8..10].iter().all(u8::is_ascii_digit)
}

#[cfg(test)]
mod tests {
    use super::{WHERE, valid_filter_date};
    #[test]
    fn filter_dates() {
        assert!(valid_filter_date("2026-12-26"));
        assert!(valid_filter_date("2026-12-26T00:00:00.000Z"));
        assert!(!valid_filter_date("26/12/2026"));
        assert!(!valid_filter_date(""));
        assert!(!valid_filter_date("2026-1-1"));
    }
    #[test]
    fn where_binds_are_text_pinned() {
        // Regression (tenant cycle-12): list+metrics 500 root.
        assert!(WHERE.contains("$7::text IS NULL"));
        assert!(WHERE.contains("$8::text IS NULL"));
        assert!(!WHERE.contains("$7::timestamptz IS NULL"));
        assert!(!WHERE.contains("$8::timestamptz IS NULL"));
    }
}
