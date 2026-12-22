//! Wave 18 finalize/discard/reclaim/repair legs. Node
//! evidence: courier-settlement-money-drizzle.repository.ts
//! finalize/repairAccounting/discard/reclaimStale. Accounting
//! posts after the finalize commit; failure is honest
//! (ACCOUNTING_FAILED + repair), never a fake success.

use rust_decimal::Decimal;
use serde_json::{Value, json};
use sqlx::{PgConnection, Row};
use uuid::Uuid;

use super::courier_logic::finalization_lines;
use super::dto::ApiError;
use super::repo::db_err;
use super::repo_courier::{dec_text, num};
use super::repo_courier_journal::{
    FINALIZED, aggregate_totals, setting, write_back_many, write_journal,
};
use super::repo_courier_write::{conflict, not_found, record_activity};

/// POST invoices/:id/discard (hard delete pre-finalize).
pub async fn discard(
    conn: &mut PgConnection,
    tenant_id: Uuid,
    invoice_id: &str,
) -> Result<Value, ApiError> {
    let state: Option<String> = sqlx::query_scalar(
        "SELECT state::text FROM \"CourierSettlementInvoice\" \
         WHERE tenant_id = $1::uuid AND id = $2 LIMIT 1 FOR UPDATE",
    )
    .bind(tenant_id)
    .bind(invoice_id)
    .fetch_optional(&mut *conn)
    .await
    .map_err(db_err)?;
    let Some(state) = state else {
        return Err(not_found("Invoice not found"));
    };
    if state == "FINALIZING" {
        return Err(conflict(
            "A finalization is in flight; reclaim it before discarding".into(),
        ));
    }
    if FINALIZED.contains(&state.as_str()) {
        return Err(conflict(format!(
            "Invoice in state {state} is financially finalized and cannot be discarded"
        )));
    }
    sqlx::query(
        "DELETE FROM \"CourierSettlementInvoice\" \
         WHERE tenant_id = $1::uuid AND id = $2",
    )
    .bind(tenant_id)
    .bind(invoice_id)
    .execute(&mut *conn)
    .await
    .map_err(db_err)?;
    Ok(json!({"invoiceId": invoice_id, "deleted": true}))
}

/// POST invoices/:id/reclaim-stale (>15min FINALIZING).
pub async fn reclaim_stale(
    conn: &mut PgConnection,
    tenant_id: Uuid,
    invoice_id: &str,
    actor: Option<&str>,
) -> Result<Value, ApiError> {
    let rows = sqlx::query(
        "UPDATE \"CourierSettlementInvoice\" SET \
         state = 'READY_FOR_REVIEW'::\"CourierSettlementInvoiceState\", \
         \"finalizingToken\" = NULL, \"finalizingStartedAt\" = NULL, \
         \"updatedAt\" = (now() AT TIME ZONE 'UTC') \
         WHERE tenant_id = $1::uuid AND id = $2 \
         AND state::text = 'FINALIZING' \
         AND (\"finalizingStartedAt\" IS NULL \
           OR \"finalizingStartedAt\" < (now() AT TIME ZONE 'UTC') \
             - interval '15 minutes') RETURNING id",
    )
    .bind(tenant_id)
    .bind(invoice_id)
    .fetch_all(&mut *conn)
    .await
    .map_err(db_err)?;
    if rows.is_empty() {
        return Ok(json!({"reclaimed": false}));
    }
    record_activity(
        conn,
        tenant_id,
        invoice_id,
        "EFFECTIVE_STATE_CHANGED",
        actor,
        json!({"reclaimedStaleFinalizing": true}),
        None,
    )
    .await?;
    Ok(json!({"reclaimed": true}))
}

/// Finalize phase-1 result carried into accounting phase.
pub struct FinalizePhase {
    /// Display id.
    pub display_id: String,
    /// Courier.
    pub courier: String,
    /// Totals JSON.
    pub totals: Value,
    /// Cost writes.
    pub cost_writes: usize,
    /// Pre-claim finalizedAt ISO, if any.
    pub finalized_at: Option<String>,
}

/// POST invoices/:id/finalize phase 1 (CAS claim + snapshot).
pub async fn finalize_phase1(
    conn: &mut PgConnection,
    tenant_id: Uuid,
    invoice_id: &str,
    actor: Option<&str>,
) -> Result<FinalizePhase, ApiError> {
    let invoice = sqlx::query(
        "SELECT id, \"displayId\", courier, state::text AS state, version, \
         to_char(\"finalizedAt\", 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS fin \
         FROM \"CourierSettlementInvoice\" \
         WHERE tenant_id = $1::uuid AND id = $2 LIMIT 1",
    )
    .bind(tenant_id)
    .bind(invoice_id)
    .fetch_optional(&mut *conn)
    .await
    .map_err(db_err)?;
    let Some(invoice) = invoice else {
        return Err(not_found("Invoice not found"));
    };
    let state: String = invoice.get("state");
    if state == "FINALIZING" {
        return Err(conflict("Invoice is already being finalized".into()));
    }
    if !matches!(state.as_str(), "READY_FOR_REVIEW" | "REVIEW_REQUIRED") {
        return Err(conflict(format!(
            "Invoice in state {state} cannot be finalized"
        )));
    }
    let red: Vec<String> = sqlx::query_scalar(
        "SELECT \"ruleId\" FROM \"CourierSettlementException\" \
         WHERE tenant_id = $1::uuid AND \"invoiceId\" = $2 \
         AND severity = 'red' ORDER BY \"createdAt\" ASC, id ASC",
    )
    .bind(tenant_id)
    .bind(invoice_id)
    .fetch_all(&mut *conn)
    .await
    .map_err(db_err)?;
    let unacked: Vec<String> = sqlx::query_scalar(
        "SELECT \"ruleId\" FROM \"CourierSettlementException\" \
         WHERE tenant_id = $1::uuid AND \"invoiceId\" = $2 \
         AND severity = 'yellow' AND status <> 'acknowledged' \
         ORDER BY \"createdAt\" ASC, id ASC",
    )
    .bind(tenant_id)
    .bind(invoice_id)
    .fetch_all(&mut *conn)
    .await
    .map_err(db_err)?;
    let require_ack = setting(conn, tenant_id, "courier_settlement_require_warning_ack")
        .await?
        .map(|v| v == "true")
        .unwrap_or(true);
    if !red.is_empty() {
        return Err(ApiError::bad(format!(
            "Blocking issues must be resolved before finalizing: {}",
            red.join(", ")
        )));
    }
    if require_ack && !unacked.is_empty() {
        return Err(ApiError::bad(format!(
            "Acknowledge warnings before finalizing: {}",
            unacked.join(", ")
        )));
    }
    let claim = sqlx::query(
        "UPDATE \"CourierSettlementInvoice\" SET \
         state = 'FINALIZING'::\"CourierSettlementInvoiceState\", \
         \"finalizingToken\" = gen_random_uuid()::text, \
         \"finalizingStartedAt\" = (now() AT TIME ZONE 'UTC'), \
         \"updatedAt\" = (now() AT TIME ZONE 'UTC') \
         WHERE tenant_id = $1::uuid AND id = $2 \
         AND state::text = ANY($3::text[]) RETURNING id",
    )
    .bind(tenant_id)
    .bind(invoice_id)
    .bind(vec!["READY_FOR_REVIEW", "REVIEW_REQUIRED"])
    .fetch_all(&mut *conn)
    .await
    .map_err(db_err)?;
    if claim.len() != 1 {
        return Err(conflict("Invoice was finalized by another request".into()));
    }
    let rows = sqlx::query(
        "SELECT \"rowNumber\", \"rowClass\"::text AS \"rowClass\", \
         \"rowKind\"::text AS \"rowKind\", \"consignmentId\", \"orderId\", \
         \"matchMethod\", \"supersededByRowId\", \"reviewState\", \
         \"declaredCollected\"::text AS dc, \"declaredCharges\"::text AS dch, \
         \"declaredNet\"::text AS dn, \"effectiveCollected\"::text AS ec, \
         \"effectiveCharges\"::text AS ech, \"effectiveNet\"::text AS en \
         FROM \"CourierSettlementRow\" WHERE tenant_id = $1::uuid \
         AND \"invoiceId\" = $2 ORDER BY \"rowNumber\" ASC",
    )
    .bind(tenant_id)
    .bind(invoice_id)
    .fetch_all(&mut *conn)
    .await
    .map_err(db_err)?;
    let totals = aggregate_totals(conn, tenant_id, invoice_id).await?;
    let version: i64 = invoice.get("version");
    let snap_count: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM \"CourierSettlementFinalizationSnapshot\" \
         WHERE tenant_id = $1::uuid AND \"invoiceId\" = $2",
    )
    .bind(tenant_id)
    .bind(invoice_id)
    .fetch_one(&mut *conn)
    .await
    .map_err(db_err)?;
    let snap_rows: Vec<Value> = rows
        .iter()
        .map(|r| {
            json!({
                "rowNumber": r.get::<i64, _>("rowNumber"),
                "rowClass": r.get::<String, _>("rowClass"),
                "rowKind": r.get::<String, _>("rowKind"),
                "consignmentId": r.get::<Option<String>, _>("consignmentId"),
                "orderId": r.get::<Option<String>, _>("orderId"),
                "matchMethod": r.get::<String, _>("matchMethod"),
                "declaredCollected": num(dec_text(r.get("dc"))),
                "declaredCharges": num(dec_text(r.get("dch"))),
                "declaredNet": num(dec_text(r.get("dn"))),
                "effectiveCollected": num(dec_text(r.get("ec"))),
                "effectiveCharges": num(dec_text(r.get("ech"))),
                "effectiveNet": num(dec_text(r.get("en"))),
                "reviewState": r.get::<String, _>("reviewState"),
            })
        })
        .collect();
    sqlx::query(
        "INSERT INTO \"CourierSettlementFinalizationSnapshot\" (tenant_id, id, \
         \"invoiceId\", version, \"takenAt\", \"takenById\", totals, rows) \
         VALUES ($1::uuid, gen_random_uuid(), $2, $3, \
         (now() AT TIME ZONE 'UTC'), $4, $5::jsonb, $6::jsonb)",
    )
    .bind(tenant_id)
    .bind(invoice_id)
    .bind(snap_count + 1)
    .bind(actor)
    .bind(totals.to_string())
    .bind(Value::Array(snap_rows).to_string())
    .execute(&mut *conn)
    .await
    .map_err(db_err)?;
    sqlx::query(
        "UPDATE \"CourierSettlementInvoice\" SET \
         state = 'FINALIZED_PENDING_ACCOUNTING'::\"CourierSettlementInvoiceState\", \
         \"effectiveTotals\" = $3::jsonb, \
         \"finalizedAt\" = (now() AT TIME ZONE 'UTC'), \"finalizedBy\" = $4, \
         \"finalizingToken\" = NULL, \"finalizingStartedAt\" = NULL, \
         version = version + 1, \"updatedAt\" = (now() AT TIME ZONE 'UTC') \
         WHERE tenant_id = $1::uuid AND id = $2",
    )
    .bind(tenant_id)
    .bind(invoice_id)
    .bind(totals.to_string())
    .bind(actor)
    .execute(&mut *conn)
    .await
    .map_err(db_err)?;
    let mut order_ids: Vec<String> = rows
        .iter()
        .filter(|r| {
            r.get::<String, _>("rowClass") == "DATA"
                && r.get::<Option<String>, _>("supersededByRowId").is_none()
        })
        .filter_map(|r| r.get::<Option<String>, _>("orderId"))
        .collect();
    order_ids.sort();
    order_ids.dedup();
    let cost_writes = write_back_many(conn, tenant_id, &order_ids, actor).await?;
    record_activity(
        conn,
        tenant_id,
        invoice_id,
        "SNAPSHOT_TAKEN",
        actor,
        json!({"totals": totals}),
        Some(&format!("snapshot:{}", version + 1)),
    )
    .await?;
    record_activity(
        conn,
        tenant_id,
        invoice_id,
        "FINALIZED",
        actor,
        json!({"totals": totals, "costWrites": cost_writes}),
        Some(&format!("finalized:{}", version + 1)),
    )
    .await?;
    Ok(FinalizePhase {
        display_id: invoice.get("displayId"),
        courier: invoice.get("courier"),
        totals,
        cost_writes,
        finalized_at: invoice.get("fin"),
    })
}

/// accounting_enabled setting.
pub async fn accounting_enabled(
    conn: &mut PgConnection,
    tenant_id: Uuid,
) -> Result<bool, ApiError> {
    Ok(setting(conn, tenant_id, "accounting_enabled")
        .await?
        .as_deref()
        == Some("true"))
}

/// Finalize accounting-disabled transition.
pub async fn finalize_skip_accounting(
    conn: &mut PgConnection,
    tenant_id: Uuid,
    invoice_id: &str,
) -> Result<(), ApiError> {
    sqlx::query(
        "UPDATE \"CourierSettlementInvoice\" SET \
         \"accountingStatus\" = 'SKIPPED_ACCOUNTING_DISABLED'::\"CourierSettlementAccountingStatus\", \
         state = 'ACCOUNTING_SKIPPED_ACCOUNTING_DISABLED'::\"CourierSettlementInvoiceState\", \
         \"updatedAt\" = (now() AT TIME ZONE 'UTC') \
         WHERE tenant_id = $1::uuid AND id = $2",
    )
    .bind(tenant_id).bind(invoice_id)
    .execute(&mut *conn).await.map_err(db_err)?;
    Ok(())
}

/// postFinalizationTx: adopt existing journal or post J1.
#[allow(clippy::too_many_arguments)]
async fn post_finalization(
    conn: &mut PgConnection,
    tenant_id: Uuid,
    invoice_id: &str,
    gross: Decimal,
    charges: Decimal,
    net: Decimal,
    entry_date_iso: &str,
    reference_no: &str,
    description: &str,
    actor: Option<&str>,
) -> Result<(String, bool), ApiError> {
    let existing: Option<Option<String>> = sqlx::query_scalar(
        "SELECT \"journalEntryId\" FROM \"CourierSettlementInvoice\" \
         WHERE tenant_id = $1::uuid AND id = $2 LIMIT 1 FOR UPDATE",
    )
    .bind(tenant_id)
    .bind(invoice_id)
    .fetch_optional(&mut *conn)
    .await
    .map_err(db_err)?;
    if let Some(Some(journal_id)) = existing {
        return Ok((journal_id, true));
    }
    let lines = finalization_lines(gross, charges, net);
    let td: Decimal = lines.iter().map(|l| l.1).sum();
    let tc: Decimal = lines.iter().map(|l| l.2).sum();
    if lines.is_empty() || (td - tc).abs() > Decimal::new(1, 2) {
        return Err(ApiError::bad(
            "Courier settlement entry is unbalanced or empty",
        ));
    }
    let journal_id = write_journal(
        conn,
        tenant_id,
        &lines,
        entry_date_iso,
        reference_no,
        description,
        actor,
    )
    .await?;
    sqlx::query(
        "UPDATE \"CourierSettlementInvoice\" SET \"journalEntryId\" = $3, \
         \"accountingStatus\" = 'POSTED'::\"CourierSettlementAccountingStatus\", \
         \"accountingError\" = NULL, \
         \"accountingAttemptedAt\" = (now() AT TIME ZONE 'UTC'), \
         \"accountingAttemptedBy\" = $4, \
         \"updatedAt\" = (now() AT TIME ZONE 'UTC') \
         WHERE tenant_id = $1::uuid AND id = $2",
    )
    .bind(tenant_id)
    .bind(invoice_id)
    .bind(&journal_id)
    .bind(actor)
    .execute(&mut *conn)
    .await
    .map_err(db_err)?;
    Ok((journal_id, false))
}

fn totals_dec(totals: &Value, key: &str) -> Decimal {
    totals
        .get(key)
        .map(|v| match v {
            Value::Number(n) => n.to_string().parse().unwrap_or(Decimal::ZERO),
            Value::String(s) => s.parse().unwrap_or(Decimal::ZERO),
            _ => Decimal::ZERO,
        })
        .unwrap_or(Decimal::ZERO)
}

/// Finalize accounting phase (post + ACCOUNTING_POSTED).
pub async fn finalize_post_accounting(
    conn: &mut PgConnection,
    tenant_id: Uuid,
    invoice_id: &str,
    phase: &FinalizePhase,
    actor: Option<&str>,
) -> Result<String, ApiError> {
    let entry_date = phase.finalized_at.clone().unwrap_or_else(|| {
        time::OffsetDateTime::now_utc()
            .format(&time::format_description::well_known::Rfc3339)
            .unwrap_or_default()
    });
    let (journal_id, adopted) = post_finalization(
        conn,
        tenant_id,
        invoice_id,
        totals_dec(&phase.totals, "collected"),
        totals_dec(&phase.totals, "charges"),
        totals_dec(&phase.totals, "net"),
        &entry_date,
        &format!("CS-{}", phase.display_id),
        &format!(
            "Courier settlement {} ({})",
            phase.display_id, phase.courier
        ),
        actor,
    )
    .await?;
    sqlx::query(
        "UPDATE \"CourierSettlementInvoice\" SET \
         \"accountingStatus\" = 'POSTED'::\"CourierSettlementAccountingStatus\", \
         state = 'ACCOUNTING_POSTED'::\"CourierSettlementInvoiceState\", \
         \"updatedAt\" = (now() AT TIME ZONE 'UTC') \
         WHERE tenant_id = $1::uuid AND id = $2",
    )
    .bind(tenant_id)
    .bind(invoice_id)
    .execute(&mut *conn)
    .await
    .map_err(db_err)?;
    record_activity(
        conn,
        tenant_id,
        invoice_id,
        "POSTED_ACCOUNTING",
        actor,
        json!({"journalEntryId": journal_id, "adopted": adopted}),
        Some(&format!("posted:{journal_id}")),
    )
    .await?;
    Ok(journal_id)
}

/// Finalize accounting-failure marking (honest FAILED state).
pub async fn finalize_mark_failed(
    conn: &mut PgConnection,
    tenant_id: Uuid,
    invoice_id: &str,
    message: &str,
    actor: Option<&str>,
) -> Result<(), ApiError> {
    sqlx::query(
        "UPDATE \"CourierSettlementInvoice\" SET \
         \"accountingStatus\" = 'FAILED'::\"CourierSettlementAccountingStatus\", \
         \"accountingError\" = $3, \
         \"accountingAttemptedAt\" = (now() AT TIME ZONE 'UTC'), \
         \"accountingAttemptedBy\" = $4, \
         state = 'ACCOUNTING_FAILED'::\"CourierSettlementInvoiceState\", \
         \"updatedAt\" = (now() AT TIME ZONE 'UTC') \
         WHERE tenant_id = $1::uuid AND id = $2",
    )
    .bind(tenant_id)
    .bind(invoice_id)
    .bind(message)
    .bind(actor)
    .execute(&mut *conn)
    .await
    .map_err(db_err)?;
    Ok(())
}

/// POST repair-accounting / post-accounting (same Node leg).
pub async fn repair_accounting(
    conn: &mut PgConnection,
    tenant_id: Uuid,
    invoice_id: &str,
    actor: Option<&str>,
) -> Result<Value, ApiError> {
    let invoice = sqlx::query(
        "SELECT id, \"displayId\", courier, state::text AS state, \
         \"effectiveTotals\", \
         to_char(\"finalizedAt\", 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS fin \
         FROM \"CourierSettlementInvoice\" \
         WHERE tenant_id = $1::uuid AND id = $2 LIMIT 1 FOR UPDATE",
    )
    .bind(tenant_id)
    .bind(invoice_id)
    .fetch_optional(&mut *conn)
    .await
    .map_err(db_err)?;
    let Some(invoice) = invoice else {
        return Err(not_found("Invoice not found"));
    };
    if invoice.get::<String, _>("state") != "ACCOUNTING_FAILED" {
        return Err(conflict(
            "Only an ACCOUNTING_FAILED invoice can be repaired".into(),
        ));
    }
    let totals = invoice
        .get::<Option<Value>, _>("effectiveTotals")
        .unwrap_or_else(|| json!({}));
    let display_id: String = invoice.get("displayId");
    let courier: String = invoice.get("courier");
    let entry_date = invoice.get::<Option<String>, _>("fin").unwrap_or_else(|| {
        time::OffsetDateTime::now_utc()
            .format(&time::format_description::well_known::Rfc3339)
            .unwrap_or_default()
    });
    let (journal_id, adopted) = post_finalization(
        conn,
        tenant_id,
        invoice_id,
        totals_dec(&totals, "collected"),
        totals_dec(&totals, "charges"),
        totals_dec(&totals, "net"),
        &entry_date,
        &format!("CS-{display_id}"),
        &format!("Courier settlement {display_id} ({courier}) — repair"),
        actor,
    )
    .await?;
    sqlx::query(
        "UPDATE \"CourierSettlementInvoice\" SET \
         state = 'ACCOUNTING_POSTED'::\"CourierSettlementInvoiceState\", \
         \"accountingStatus\" = 'POSTED'::\"CourierSettlementAccountingStatus\", \
         \"accountingError\" = NULL, \"updatedAt\" = (now() AT TIME ZONE 'UTC') \
         WHERE tenant_id = $1::uuid AND id = $2",
    )
    .bind(tenant_id)
    .bind(invoice_id)
    .execute(&mut *conn)
    .await
    .map_err(db_err)?;
    record_activity(
        conn,
        tenant_id,
        invoice_id,
        "ACCOUNTING_REPAIRED",
        actor,
        json!({"journalEntryId": journal_id, "adopted": adopted}),
        Some(&format!("repaired:{journal_id}")),
    )
    .await?;
    let totals_out = json!({
        "collected": num(totals_dec(&totals, "collected")),
        "charges": num(totals_dec(&totals, "charges")),
        "net": num(totals_dec(&totals, "net")),
        "residual": num(totals_dec(&totals, "residual")),
        "cashReceived": num(totals_dec(&totals, "cashReceived")),
        "cashDisbursed": num(totals_dec(&totals, "cashDisbursed")),
    });
    Ok(
        json!({"invoiceId": invoice_id, "state": "ACCOUNTING_POSTED",
        "accountingStatus": "POSTED", "journalEntryId": journal_id,
        "totals": totals_out, "warnings": [], "costWrites": 0}),
    )
}
