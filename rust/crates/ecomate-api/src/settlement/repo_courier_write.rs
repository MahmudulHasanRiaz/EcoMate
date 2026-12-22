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
use rust_decimal::Decimal;
use serde_json::{Value, json};
use sqlx::{PgConnection, Row};
use uuid::Uuid;

use super::courier_logic::{Finding, RowCtx, eval_row};
use super::dto::ApiError;
use super::repo::db_err;
use super::repo_courier::{Bind, dec_text, rows_json, text};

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

/// POST exceptions/:id/acknowledge (red = Node NotFound).
pub async fn ack_exception(
    conn: &mut PgConnection,
    tenant_id: Uuid,
    invoice_id: &str,
    exception_id: &str,
    actor: Option<&str>,
) -> Result<Value, ApiError> {
    let found = rows_json(
        conn,
        format!(
            "SELECT {EXCEPTION_JSON} AS j FROM \"CourierSettlementException\" e \
         WHERE e.tenant_id = $1::uuid AND e.id = $2 AND e.\"invoiceId\" = $3 \
         ORDER BY e.id ASC LIMIT 1"
        ),
        vec![
            Bind::Tenant(tenant_id),
            text(Some(exception_id)),
            text(Some(invoice_id)),
        ],
    )
    .await?;
    let Some(ex) = found.into_iter().next() else {
        return Err(not_found("Exception not found"));
    };
    if ex.get("severity").and_then(Value::as_str) == Some("red") {
        return Err(not_found(
            "Red exceptions cannot be acknowledged; resolve the underlying issue",
        ));
    }
    let updated = rows_json(
        conn,
        format!(
            "UPDATE \"CourierSettlementException\" e SET status = 'acknowledged', \
         \"resolvedAt\" = (now() AT TIME ZONE 'UTC'), \"resolvedBy\" = $3, \
         \"updatedAt\" = (now() AT TIME ZONE 'UTC') \
         WHERE e.tenant_id = $1::uuid AND e.id = $2 \
         RETURNING {EXCEPTION_JSON} AS j"
        ),
        vec![
            Bind::Tenant(tenant_id),
            text(Some(exception_id)),
            text(actor),
        ],
    )
    .await?;
    let Some(updated) = updated.into_iter().next() else {
        return Err(ApiError(HttpError::internal()));
    };
    refresh_invoice_state(conn, tenant_id, invoice_id, actor).await?;
    Ok(updated)
}

/// GET rows/:rowId (row + exceptions + adjustments; 400 missing).
pub async fn row_detail(
    conn: &mut PgConnection,
    tenant_id: Uuid,
    row_id: &str,
) -> Result<Value, ApiError> {
    let rows = rows_json(
        conn,
        format!(
            "SELECT {ROW_JSON} AS j FROM \"CourierSettlementRow\" r \
         WHERE r.tenant_id = $1::uuid AND r.id = $2 LIMIT 1"
        ),
        vec![Bind::Tenant(tenant_id), text(Some(row_id))],
    )
    .await?;
    let Some(mut row) = rows.into_iter().next() else {
        return Err(ApiError::bad("Row not found"));
    };
    let exceptions = rows_json(
        conn,
        format!(
            "SELECT {EXCEPTION_JSON} AS j FROM \"CourierSettlementException\" e \
         WHERE e.tenant_id = $1::uuid AND e.\"rowId\" = $2 \
         ORDER BY e.id ASC"
        ),
        vec![Bind::Tenant(tenant_id), text(Some(row_id))],
    )
    .await?;
    let adjustments =
        super::repo_courier_detail::list_adjustments_for_row(conn, tenant_id, row_id).await?;
    if let Value::Object(m) = &mut row {
        m.insert("exceptions".into(), json!(exceptions));
        m.insert("adjustments".into(), json!(adjustments));
    }
    Ok(row)
}

/// POST rows/:rowId/match (manualMatchRow + activity + refresh).
pub async fn manual_match(
    conn: &mut PgConnection,
    tenant_id: Uuid,
    row_id: &str,
    order_id: &str,
    reason: Option<&str>,
    actor: Option<&str>,
) -> Result<Value, ApiError> {
    let row = sqlx::query(
        "SELECT \"invoiceId\", \"rowNumber\", \"consignmentId\", \"dispatchId\" \
         FROM \"CourierSettlementRow\" WHERE tenant_id = $1::uuid AND id = $2 \
         LIMIT 1 FOR UPDATE",
    )
    .bind(tenant_id)
    .bind(row_id)
    .fetch_optional(&mut *conn)
    .await
    .map_err(db_err)?;
    let Some(row) = row else {
        return Err(not_found("Row not found"));
    };
    let (invoice_id, row_number, consignment, old_dispatch): (
        String,
        i64,
        Option<String>,
        Option<String>,
    ) = (
        row.get("invoiceId"),
        row.get("rowNumber"),
        row.get("consignmentId"),
        row.get("dispatchId"),
    );
    let order = sqlx::query(
        "SELECT id, \"displayId\" FROM \"Order\" \
         WHERE tenant_id = $1::uuid AND id = $2 LIMIT 1",
    )
    .bind(tenant_id)
    .bind(order_id)
    .fetch_optional(&mut *conn)
    .await
    .map_err(db_err)?;
    let Some(order) = order else {
        return Err(not_found("Order not found"));
    };
    let display_id: Option<String> = order.get("displayId");
    let dispatches = sqlx::query(
        "SELECT id, \"consignmentId\", \"credentialSetId\" FROM \"Dispatch\" \
         WHERE tenant_id = $1::uuid AND \"orderId\" = $2 ORDER BY id ASC",
    )
    .bind(tenant_id)
    .bind(order_id)
    .fetch_all(&mut *conn)
    .await
    .map_err(db_err)?;
    let pinned: Vec<_> = dispatches
        .iter()
        .filter(|d| {
            consignment
                .as_deref()
                .is_none_or(|c| d.get::<Option<String>, _>("consignmentId").as_deref() == Some(c))
        })
        .collect();
    let mut accounts: Vec<String> = pinned
        .iter()
        .filter_map(|d| d.get::<Option<String>, _>("credentialSetId"))
        .collect();
    accounts.sort();
    accounts.dedup();
    let credential = if accounts.len() == 1 {
        Some(accounts[0].clone())
    } else {
        None
    };
    let dispatch_id = if pinned.len() == 1 {
        Some(pinned[0].get::<String, _>("id"))
    } else {
        old_dispatch
    };
    sqlx::query(
        "UPDATE \"CourierSettlementRow\" SET \"orderId\" = $3, \
         \"dispatchId\" = $4, \"credentialSetId\" = $5, \
         \"matchMethod\" = 'MANUAL', \
         \"matchedAt\" = (now() AT TIME ZONE 'UTC'), \
         \"matchContext\" = $6::jsonb, \
         \"updatedAt\" = (now() AT TIME ZONE 'UTC') \
         WHERE tenant_id = $1::uuid AND id = $2",
    )
    .bind(tenant_id)
    .bind(row_id)
    .bind(order_id)
    .bind(dispatch_id.as_deref())
    .bind(credential.as_deref())
    .bind(
        json!({"manualBy": actor, "reason": reason,
        "orderDisplayId": display_id})
        .to_string(),
    )
    .execute(&mut *conn)
    .await
    .map_err(db_err)?;
    sqlx::query(
        "DELETE FROM \"CourierSettlementException\" \
         WHERE tenant_id = $1::uuid AND \"rowId\" = $2 \
         AND \"ruleId\" = 'NO_MATCH' AND status <> 'acknowledged'",
    )
    .bind(tenant_id)
    .bind(row_id)
    .execute(&mut *conn)
    .await
    .map_err(db_err)?;
    record_activity(
        conn,
        tenant_id,
        &invoice_id,
        "MATCHED",
        actor,
        json!({"rowNumber": row_number, "orderId": order_id,
            "manual": true, "reason": reason}),
        None,
    )
    .await?;
    refresh_invoice_state(conn, tenant_id, &invoice_id, actor).await?;
    let rows = rows_json(
        conn,
        format!(
            "SELECT {ROW_JSON} AS j FROM \"CourierSettlementRow\" r \
         WHERE r.tenant_id = $1::uuid AND r.id = $2 LIMIT 1"
        ),
        vec![Bind::Tenant(tenant_id), text(Some(row_id))],
    )
    .await?;
    rows.into_iter()
        .next()
        .ok_or_else(|| ApiError(HttpError::internal()))
}

/// materializeExceptions for one row (acknowledged preserved by
/// Node semantics: existing row updated in place, status kept).
pub(super) async fn materialize_row(
    conn: &mut PgConnection,
    tenant_id: Uuid,
    invoice_id: &str,
    row_id: &str,
    order_id: Option<&str>,
    dispatch_id: Option<&str>,
    findings: &[Finding],
) -> Result<(), ApiError> {
    let existing = sqlx::query(
        "SELECT id, \"ruleId\" FROM \"CourierSettlementException\" \
         WHERE tenant_id = $1::uuid AND \"invoiceId\" = $2 AND \"rowId\" = $3 \
         ORDER BY id ASC",
    )
    .bind(tenant_id)
    .bind(invoice_id)
    .bind(row_id)
    .fetch_all(&mut *conn)
    .await
    .map_err(db_err)?;
    for ex in &existing {
        let rule: String = ex.get("ruleId");
        if !findings.iter().any(|f| f.id == rule) {
            sqlx::query(
                "DELETE FROM \"CourierSettlementException\" \
                 WHERE tenant_id = $1::uuid AND id = $2",
            )
            .bind(tenant_id)
            .bind(ex.get::<String, _>("id"))
            .execute(&mut *conn)
            .await
            .map_err(db_err)?;
        }
    }
    for f in findings {
        let blocked = f.blocking || f.severity == "red";
        if let Some(prior) = existing
            .iter()
            .find(|e| e.get::<String, _>("ruleId") == f.id)
        {
            sqlx::query(
                "UPDATE \"CourierSettlementException\" SET severity = $3, \
                 blocked = $4, message = $5, context = '{}'::jsonb, \
                 \"updatedAt\" = (now() AT TIME ZONE 'UTC') \
                 WHERE tenant_id = $1::uuid AND id = $2",
            )
            .bind(tenant_id)
            .bind(prior.get::<String, _>("id"))
            .bind(f.severity)
            .bind(blocked)
            .bind(&f.message)
            .execute(&mut *conn)
            .await
            .map_err(db_err)?;
        } else {
            sqlx::query(
                "INSERT INTO \"CourierSettlementException\" (tenant_id, id, \
                 \"invoiceId\", \"rowId\", \"orderId\", \"dispatchId\", \"ruleId\", \
                 severity, blocked, status, message, context, \
                 \"createdAt\", \"updatedAt\") VALUES ($1::uuid, \
                 gen_random_uuid(), $2, $3, $4, $5, $6, $7, $8, 'open', $9, \
                 '{}'::jsonb, (now() AT TIME ZONE 'UTC'), \
                 (now() AT TIME ZONE 'UTC'))",
            )
            .bind(tenant_id)
            .bind(invoice_id)
            .bind(row_id)
            .bind(order_id)
            .bind(dispatch_id)
            .bind(f.id)
            .bind(f.severity)
            .bind(blocked)
            .bind(&f.message)
            .execute(&mut *conn)
            .await
            .map_err(db_err)?;
        }
    }
    Ok(())
}

/// POST rows/:rowId/revalidate (Node arithmeticDelta=0 there).
pub async fn revalidate_row(
    conn: &mut PgConnection,
    tenant_id: Uuid,
    row_id: &str,
) -> Result<Value, ApiError> {
    let row = sqlx::query(
        "SELECT r.\"invoiceId\", r.\"orderId\", r.\"dispatchId\", \
         r.\"rowClass\"::text AS \"rowClass\", r.\"rowKind\"::text AS \"rowKind\", \
         r.identifier, r.\"matchMethod\", \
         r.\"declaredResidual\"::text AS residual, \
         r.\"declaredCharges\"::text AS charges, \
         r.\"effectiveCollected\"::text AS collected, \
         r.\"effectiveNet\"::text AS net \
         FROM \"CourierSettlementRow\" r \
         JOIN \"CourierSettlementInvoice\" i ON i.id = r.\"invoiceId\" \
         AND i.tenant_id = $1::uuid \
         WHERE r.tenant_id = $1::uuid AND r.id = $2 LIMIT 1",
    )
    .bind(tenant_id)
    .bind(row_id)
    .fetch_optional(&mut *conn)
    .await
    .map_err(db_err)?;
    let Some(row) = row else {
        // Node dereferences row! — preserve as 500, never invent 404.
        return Err(ApiError(HttpError::internal()));
    };
    let invoice_id: String = row.get("invoiceId");
    let order_id: Option<String> = row.get("orderId");
    let dispatch_id: Option<String> = row.get("dispatchId");
    let findings = eval_row(&RowCtx {
        row_class: row.get("rowClass"),
        row_kind: row.get("rowKind"),
        has_identifier: row.get::<Option<String>, _>("identifier").is_some(),
        matched: row.get::<String, _>("matchMethod") != "NONE",
        residual: dec_text(row.get("residual")),
        arithmetic_delta: Decimal::ZERO,
        declared_charges: dec_text(row.get("charges")),
        effective_collected: dec_text(row.get("collected")),
        effective_net: dec_text(row.get("net")),
        ..Default::default()
    });
    materialize_row(
        conn,
        tenant_id,
        &invoice_id,
        row_id,
        order_id.as_deref(),
        dispatch_id.as_deref(),
        &findings,
    )
    .await?;
    refresh_invoice_state(conn, tenant_id, &invoice_id, None).await?;
    Ok(json!(
        findings.iter().map(Finding::to_json).collect::<Vec<_>>()
    ))
}
