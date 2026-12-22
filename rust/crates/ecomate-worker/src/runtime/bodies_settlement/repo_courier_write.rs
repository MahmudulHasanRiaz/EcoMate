//! Wave 18 courier-settlement write/read legs (non-money):
//! acknowledge, manual match, revalidate, finance-rule approve,
//! reconciliation queue, row detail, cost projection,
//! apply-credit. Node evidence: exceptions.service.ts,
//! reconciliation.service.ts, courier-settlement-drizzle
//! .repository.ts (acknowledge/refresh/materialize/manualMatch/
//! approveFinanceRuleWrite/costProjectionRows), controller
//! reconciliationQueue/getRow, customer-credit-drizzle
//! .repository.ts applyCredit. tenant_id=$1::uuid everywhere;
//! money exact Decimal text binds.

use ecomate_core::error::HttpError;
use serde_json::{Value, json};
use sqlx::{PgConnection, Row};
use uuid::Uuid;

use super::ApiError;
use super::db_err;

pub(super) fn not_found(msg: &str) -> ApiError {
    ApiError(HttpError::not_found(msg.to_string()))
}
pub(super) fn conflict(msg: String) -> ApiError {
    ApiError(HttpError::conflict(msg))
}

const EXCEPTION_JSON: &str = "jsonb_build_object('tenantId',e.tenant_id,'id',e.id,\
 'invoiceId',e.\"invoiceId\",'rowId',e.\"rowId\",'orderId',e.\"orderId\",\
 'dispatchId',e.\"dispatchId\",'ruleId',e.\"ruleId\",'severity',e.severity,\
 'status',e.status,'blocked',e.blocked,'message',e.message,'context',e.context,\
 'resolvedAt',to_char(e.\"resolvedAt\",'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"'),\
 'resolvedBy',e.\"resolvedBy\",\
 'createdAt',to_char(e.\"createdAt\",'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"'),\
 'updatedAt',to_char(e.\"updatedAt\",'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"'))";

pub(super) const ROW_JSON: &str = "jsonb_build_object('tenantId',r.tenant_id,'id',r.id,\
 'invoiceId',r.\"invoiceId\",'rowNumber',r.\"rowNumber\",\
 'rowClass',r.\"rowClass\"::text,'rowKind',r.\"rowKind\"::text,\
 'consignmentId',r.\"consignmentId\",'orderId',r.\"orderId\",\
 'dispatchId',r.\"dispatchId\",'credentialSetId',r.\"credentialSetId\",\
 'identifier',r.identifier,'declaredCollected',r.\"declaredCollected\"::text,\
 'declaredCharges',r.\"declaredCharges\"::text,\
 'declaredNet',r.\"declaredNet\"::text,\
 'declaredResidual',r.\"declaredResidual\"::text,\
 'effectiveCollected',r.\"effectiveCollected\"::text,\
 'effectiveCharges',r.\"effectiveCharges\"::text,\
 'effectiveNet',r.\"effectiveNet\"::text,\
 'effectiveResidual',r.\"effectiveResidual\"::text,\
 'matchMethod',r.\"matchMethod\",\
 'matchedAt',to_char(r.\"matchedAt\",'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"'),\
 'matchContext',r.\"matchContext\",'rawJson',r.\"rawJson\",\
 'normalized',r.normalized,'hasAdjustment',r.\"hasAdjustment\",\
 'reviewState',r.\"reviewState\",'supersededByRowId',r.\"supersededByRowId\",\
 'supersededByInvoiceId',r.\"supersededByInvoiceId\",\
 'supersededAt',to_char(r.\"supersededAt\",'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"'),\
 'createdAt',to_char(r.\"createdAt\",'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"'),\
 'updatedAt',to_char(r.\"updatedAt\",'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"'))";

/// activity.record with dedupe no-op (Node P2002 swallow).
pub(super) async fn record_activity(
    conn: &mut PgConnection,
    tenant_id: Uuid,
    invoice_id: &str,
    action: &str,
    actor: Option<&str>,
    detail: Value,
    dedupe_key: Option<&str>,
) -> Result<(), ApiError> {
    sqlx::query(
        "INSERT INTO \"CourierSettlementActivity\" (tenant_id, id, \
         \"invoiceId\", action, actor, timestamp, detail, \"dedupeKey\") \
         VALUES ($1::uuid, gen_random_uuid(), $2, \
         $3::\"CourierSettlementActivityAction\", $4, \
         (now() AT TIME ZONE 'UTC'), $5::jsonb, $6) \
         ON CONFLICT (\"invoiceId\", action, \"dedupeKey\") DO NOTHING",
    )
    .bind(tenant_id)
    .bind(invoice_id)
    .bind(action)
    .bind(actor)
    .bind(detail.to_string())
    .bind(dedupe_key)
    .execute(&mut *conn)
    .await
    .map_err(db_err)?;
    Ok(())
}

/// refreshInvoiceState: pre-finalize state from open exceptions.
pub(super) async fn refresh_invoice_state(
    conn: &mut PgConnection,
    tenant_id: Uuid,
    invoice_id: &str,
    actor: Option<&str>,
) -> Result<(), ApiError> {
    let row = sqlx::query(
        "SELECT state::text AS state FROM \"CourierSettlementInvoice\" \
         WHERE tenant_id = $1::uuid AND id = $2 LIMIT 1",
    )
    .bind(tenant_id)
    .bind(invoice_id)
    .fetch_optional(&mut *conn)
    .await
    .map_err(db_err)?;
    let Some(row) = row else { return Ok(()) };
    let state: String = row.get("state");
    const PRE: [&str; 7] = [
        "UPLOADED",
        "ANALYZED",
        "MAPPING_REQUIRED",
        "IMPORTING",
        "READY_FOR_REVIEW",
        "REVIEW_REQUIRED",
        "ISSUE_FOUND",
    ];
    if !PRE.contains(&state.as_str()) {
        return Ok(());
    }
    let counts = sqlx::query(
        "SELECT count(*) FILTER (WHERE severity = 'red') AS red, \
         count(*) FILTER (WHERE severity = 'yellow') AS yellow \
         FROM \"CourierSettlementException\" WHERE tenant_id = $1::uuid \
         AND \"invoiceId\" = $2 AND status = 'open'",
    )
    .bind(tenant_id)
    .bind(invoice_id)
    .fetch_one(&mut *conn)
    .await
    .map_err(db_err)?;
    let (red, yellow): (i64, i64) = (counts.get("red"), counts.get("yellow"));
    let next = if red > 0 {
        "ISSUE_FOUND"
    } else if yellow > 0 {
        "REVIEW_REQUIRED"
    } else {
        "READY_FOR_REVIEW"
    };
    if next == state {
        return Ok(());
    }
    sqlx::query(
        "UPDATE \"CourierSettlementInvoice\" SET \
         state = $3::\"CourierSettlementInvoiceState\", \
         \"updatedAt\" = (now() AT TIME ZONE 'UTC') \
         WHERE tenant_id = $1::uuid AND id = $2",
    )
    .bind(tenant_id)
    .bind(invoice_id)
    .bind(next)
    .execute(&mut *conn)
    .await
    .map_err(db_err)?;
    record_activity(
        conn,
        tenant_id,
        invoice_id,
        "EFFECTIVE_STATE_CHANGED",
        actor,
        json!({"from": state, "to": next, "reason": "exception re-evaluation"}),
        Some(&format!("state-refresh:{invoice_id}:{state}:{next}")),
    )
    .await
}
