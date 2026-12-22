//! Wave 18 commit leg: draft claim, rows, exceptions,
//! settlement payments, credit grants. Node evidence:
//! courier-settlement-import-drizzle.repository.ts
//! commitImport and bookSettlementPayments.

use std::collections::{HashMap, HashSet};

use rust_decimal::Decimal;
use serde_json::{Value, json};
use sqlx::{PgConnection, Row};
use uuid::Uuid;

use super::courier_logic::Finding;
use super::dto::ApiError;
use super::repo::db_err;
use super::repo_courier::{num, round2};
use super::repo_courier_import::{DRAFT_STATES, Prepared, derive_credential, prepare};
use super::repo_courier_write::{conflict, record_activity};

/// commit(): draft claim (FOR UPDATE + state + no rows) then
/// rows + exceptions + settlement payments + credit grants.
#[allow(clippy::too_many_arguments)]
pub async fn commit(
    conn: &mut PgConnection,
    tenant_id: Uuid,
    invoice_id: &str,
    bytes: &[u8],
    filename: &str,
    mime: Option<&str>,
    courier_in: Option<&str>,
    actor: Option<&str>,
) -> Result<Value, ApiError> {
    let invoice = sqlx::query(
        "SELECT id, \"displayId\", state::text AS state, \"fileSha256\" \
         FROM \"CourierSettlementInvoice\" WHERE tenant_id = $1::uuid \
         AND id = $2 LIMIT 1 FOR UPDATE",
    )
    .bind(tenant_id)
    .bind(invoice_id)
    .fetch_optional(&mut *conn)
    .await
    .map_err(db_err)?;
    let Some(invoice) = invoice else {
        return Err(ApiError::bad("Invoice not found"));
    };
    let state: String = invoice.get("state");
    if !DRAFT_STATES.contains(&state.as_str()) && state != "IMPORTING" {
        return Err(conflict("This invoice has already been imported.".into()));
    }
    let existing_rows: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM \"CourierSettlementRow\" \
         WHERE tenant_id = $1::uuid AND \"invoiceId\" = $2",
    )
    .bind(tenant_id)
    .bind(invoice_id)
    .fetch_one(&mut *conn)
    .await
    .map_err(db_err)?;
    if existing_rows > 0 {
        return Err(conflict("This invoice has already been imported.".into()));
    }
    let p = prepare(
        conn,
        tenant_id,
        bytes,
        filename,
        mime,
        courier_in,
        None,
        Some(invoice_id),
    )
    .await?;
    let mut row_id_by_number: HashMap<i64, String> = HashMap::new();
    for r in &p.rows {
        let review = if r.findings.iter().any(|f| f.severity == "red") {
            "red"
        } else if r.findings.iter().any(|f| f.severity == "yellow") {
            "yellow"
        } else {
            "green"
        };
        let identifier = r
            .row
            .consignment_id
            .clone()
            .or_else(|| r.row.display_id.clone())
            .or_else(|| r.row.tracking_code.clone());
        let id: String = sqlx::query_scalar(
            "INSERT INTO \"CourierSettlementRow\" (tenant_id, id, \
             \"invoiceId\", \"rowNumber\", \"rowClass\", \"rowKind\", \
             \"consignmentId\", \"orderId\", \"dispatchId\", \
             \"credentialSetId\", identifier, \"declaredCollected\", \
             \"declaredCharges\", \"declaredNet\", \"declaredResidual\", \
             \"effectiveCollected\", \"effectiveCharges\", \"effectiveNet\", \
             \"effectiveResidual\", \"matchMethod\", \"matchedAt\", \
             \"matchContext\", \"rawJson\", normalized, \"hasAdjustment\", \
             \"reviewState\", \"createdAt\", \"updatedAt\") VALUES \
             ($1::uuid, gen_random_uuid(), $2, $3, \
             $4::\"CourierSettlementRowClass\", \
             $5::\"CourierSettlementRowKind\", $6, $7, $8, $9, $10, \
             $11::numeric, $12::numeric, $13::numeric, $14::numeric, \
             $15::numeric, $16::numeric, $17::numeric, $18::numeric, $19, \
             CASE WHEN $19 = 'NONE' THEN NULL \
               ELSE (now() AT TIME ZONE 'UTC') END, \
             $20::jsonb, $21::jsonb, $22::jsonb, false, $23, \
             (now() AT TIME ZONE 'UTC'), (now() AT TIME ZONE 'UTC')) \
             RETURNING id",
        )
        .bind(tenant_id)
        .bind(invoice_id)
        .bind(r.row.row_number)
        .bind(&r.row.row_class)
        .bind(&r.row.row_kind)
        .bind(r.row.consignment_id.as_deref())
        .bind(r.order_id.as_deref())
        .bind(r.dispatch_id.as_deref())
        .bind(r.credential_set_id.as_deref())
        .bind(identifier.as_deref())
        .bind(r.row.collected.to_string())
        .bind(r.row.charges.to_string())
        .bind(r.row.net.to_string())
        .bind(r.row.residual.to_string())
        .bind(r.row.collected.to_string())
        .bind(r.row.charges.to_string())
        .bind(r.row.net.to_string())
        .bind(r.row.residual.to_string())
        .bind(&r.match_method)
        .bind(r.match_context.to_string())
        .bind(Value::Object(r.row.raw.clone()).to_string())
        .bind(Value::Object(r.row.raw.clone()).to_string())
        .bind(review)
        .fetch_one(&mut *conn)
        .await
        .map_err(db_err)?;
        row_id_by_number.insert(r.row.row_number, id);
    }
    let insert_exception = |f: &Finding| {
        (
            f.id,
            f.severity,
            f.blocking || f.severity == "red",
            f.message.clone(),
        )
    };
    for f in &p.invoice_findings {
        let (rule, severity, blocked, message) = insert_exception(f);
        sqlx::query(
            "INSERT INTO \"CourierSettlementException\" (tenant_id, id, \
             \"invoiceId\", \"rowId\", \"orderId\", \"dispatchId\", \"ruleId\", \
             severity, status, blocked, message, context, \"createdAt\", \
             \"updatedAt\") VALUES ($1::uuid, gen_random_uuid(), $2, NULL, \
             NULL, NULL, $3, $4, 'open', $5, $6, NULL, \
             (now() AT TIME ZONE 'UTC'), (now() AT TIME ZONE 'UTC'))",
        )
        .bind(tenant_id)
        .bind(invoice_id)
        .bind(rule)
        .bind(severity)
        .bind(blocked)
        .bind(&message)
        .execute(&mut *conn)
        .await
        .map_err(db_err)?;
    }
    for r in &p.rows {
        for f in &r.findings {
            let (rule, severity, blocked, message) = insert_exception(f);
            sqlx::query(
                "INSERT INTO \"CourierSettlementException\" (tenant_id, id, \
                 \"invoiceId\", \"rowId\", \"orderId\", \"dispatchId\", \
                 \"ruleId\", severity, status, blocked, message, context, \
                 \"createdAt\", \"updatedAt\") VALUES ($1::uuid, \
                 gen_random_uuid(), $2, $3, $4, $5, $6, $7, 'open', $8, \
                 $9, $10::jsonb, (now() AT TIME ZONE 'UTC'), \
                 (now() AT TIME ZONE 'UTC'))",
            )
            .bind(tenant_id)
            .bind(invoice_id)
            .bind(row_id_by_number.get(&r.row.row_number))
            .bind(r.order_id.as_deref())
            .bind(r.dispatch_id.as_deref())
            .bind(rule)
            .bind(severity)
            .bind(blocked)
            .bind(&message)
            .bind(json!({"rowNumber": r.row.row_number}).to_string())
            .execute(&mut *conn)
            .await
            .map_err(db_err)?;
        }
    }
    book_settlement_payments(conn, tenant_id, invoice_id, &p, actor).await?;
    let credential = derive_credential(&p);
    let invoice_date = p.parsed.invoice_date.clone().unwrap_or_else(|| {
        time::OffsetDateTime::now_utc()
            .format(&time::format_description::well_known::Rfc3339)
            .unwrap_or_default()
    });
    sqlx::query(
        "UPDATE \"CourierSettlementInvoice\" SET \
         state = $3::\"CourierSettlementInvoiceState\", \"rowCount\" = $4, \
         provider = $5, courier = $6, \"credentialSetId\" = $7, \
         \"invoiceNo\" = $8, \
         \"invoiceDate\" = ($9::timestamptz AT TIME ZONE 'UTC'), \
         \"sourceHeaders\" = $10::jsonb, \
         \"updatedAt\" = (now() AT TIME ZONE 'UTC') \
         WHERE tenant_id = $1::uuid AND id = $2",
    )
    .bind(tenant_id)
    .bind(invoice_id)
    .bind(&p.state)
    .bind(p.rows.len() as i64)
    .bind(p.parsed.provider)
    .bind(&p.courier)
    .bind(credential.as_deref())
    .bind(&p.parsed.invoice_no)
    .bind(&invoice_date)
    .bind(json!(p.parsed.headers).to_string())
    .execute(&mut *conn)
    .await
    .map_err(db_err)?;
    let sha = invoice
        .get::<Option<String>, _>("fileSha256")
        .unwrap_or_else(|| p.sha256.clone());
    record_activity(
        conn,
        tenant_id,
        invoice_id,
        "IMPORTED",
        actor,
        json!({"provider": p.parsed.provider, "rows": p.rows.len(),
            "dataRows": p.data_count, "matched": p.matched_count,
            "duplicateFile": p.duplicate_file}),
        Some(&format!("import:{sha}")),
    )
    .await?;
    record_activity(
        conn,
        tenant_id,
        invoice_id,
        "MATCHED",
        actor,
        json!({"matched": p.matched_count,
            "unmatched": p.data_count - p.matched_count}),
        Some(&format!("matched:{}", p.matched_count)),
    )
    .await?;
    Ok(json!({"invoiceId": invoice_id,
        "displayId": invoice.get::<String, _>("displayId"),
        "provider": p.parsed.provider, "state": p.state,
        "rowCount": p.rows.len(), "matchedCount": p.matched_count,
        "severity": p.severity(), "blocking": p.blocking(),
        "duplicateFile": p.duplicate_file}))
}

/// bookSettlementPayments: DELIVERY rows, collected>0, one PAID
/// courier_settlement payment per order + marginal credit grant.
async fn book_settlement_payments(
    conn: &mut PgConnection,
    tenant_id: Uuid,
    invoice_id: &str,
    p: &Prepared,
    actor: Option<&str>,
) -> Result<(), ApiError> {
    let mut settled: HashMap<String, Decimal> = HashMap::new();
    let mut seq: Vec<String> = Vec::new();
    for r in &p.rows {
        if r.row.row_class != "DATA" || r.row.row_kind != "DELIVERY" {
            continue;
        }
        let Some(order_id) = &r.order_id else {
            continue;
        };
        if r.row.collected <= Decimal::ZERO {
            continue;
        }
        if !settled.contains_key(order_id) {
            seq.push(order_id.clone());
        }
        *settled.entry(order_id.clone()).or_default() += r.row.collected;
    }
    if settled.is_empty() {
        return Ok(());
    }
    let order_ids: Vec<String> = seq.clone();
    let txn_ids: Vec<String> = order_ids
        .iter()
        .map(|o| format!("{invoice_id}:{o}"))
        .collect();
    let already: Vec<String> = sqlx::query_scalar(
        "SELECT \"transactionId\" FROM \"Payment\" \
         WHERE tenant_id = $1::uuid AND \"transactionId\" = ANY($2::text[]) \
         AND \"gatewayCode\" = 'courier_settlement'",
    )
    .bind(tenant_id)
    .bind(&txn_ids)
    .fetch_all(&mut *conn)
    .await
    .map_err(db_err)?;
    let booked: HashSet<String> = already.into_iter().collect();
    let mut sorted = order_ids.clone();
    sorted.sort();
    sqlx::query(
        "SELECT id FROM \"Order\" WHERE tenant_id = $1::uuid \
         AND id = ANY($2::text[]) ORDER BY id ASC FOR UPDATE",
    )
    .bind(tenant_id)
    .bind(&sorted)
    .fetch_all(&mut *conn)
    .await
    .map_err(db_err)?;
    let due_orders = sqlx::query(
        "SELECT id, total::text AS total, \"customerId\" FROM \"Order\" \
         WHERE tenant_id = $1::uuid AND id = ANY($2::text[])",
    )
    .bind(tenant_id)
    .bind(&order_ids)
    .fetch_all(&mut *conn)
    .await
    .map_err(db_err)?;
    let due_payments = sqlx::query(
        "SELECT \"orderId\", amount::text AS amount, status::text AS status \
         FROM \"Payment\" WHERE tenant_id = $1::uuid \
         AND \"orderId\" = ANY($2::text[])",
    )
    .bind(tenant_id)
    .bind(&order_ids)
    .fetch_all(&mut *conn)
    .await
    .map_err(db_err)?;
    for order_id in &seq {
        let transaction_id = format!("{invoice_id}:{order_id}");
        if booked.contains(&transaction_id) {
            continue;
        }
        let amount = round2(settled[order_id]);
        let payment_id: String = sqlx::query_scalar(
            "INSERT INTO \"Payment\" (tenant_id, id, \"orderId\", \
             \"gatewayCode\", \"accountId\", amount, \"transactionId\", \
             \"providerPaymentId\", screenshot, account, \"recordedBy\", \
             \"submittedBy\", \"recordedAt\", status, \"verifiedBy\", \
             \"verifiedAt\", \"verificationSource\", notes, \"feeAmount\", \
             \"sourceOrderId\", \"appliedCreditAmount\", \"sourcePaymentId\", \
             \"journalEntryId\", \"reversalJournalEntryId\", \"createdAt\") \
             VALUES ($1::uuid, gen_random_uuid(), $2, 'courier_settlement', \
             NULL, $3::numeric, $4, NULL, NULL, $5, $6, NULL, \
             (now() AT TIME ZONE 'UTC'), 'PAID'::\"PaymentStatus\", NULL, \
             NULL, NULL, $7, NULL, NULL, NULL, NULL, NULL, NULL, \
             (now() AT TIME ZONE 'UTC')) RETURNING id",
        )
        .bind(tenant_id)
        .bind(order_id)
        .bind(amount.to_string())
        .bind(&transaction_id)
        .bind(&p.courier)
        .bind(actor.map(|a| format!("staff:{a}")))
        .bind(format!(
            "Courier settlement {invoice_id}: {} collected {}",
            p.courier,
            num(amount)
        ))
        .fetch_one(&mut *conn)
        .await
        .map_err(db_err)?;
        let due = due_orders
            .iter()
            .find(|o| o.get::<String, _>("id") == *order_id);
        if let Some(due) = due
            && let Some(customer_id) = due.get::<Option<String>, _>("customerId")
        {
            let paid_before: Decimal = due_payments
                .iter()
                .filter(|pay| {
                    pay.get::<String, _>("orderId") == *order_id
                        && pay.get::<String, _>("status") == "PAID"
                })
                .map(|pay| super::repo_courier::dec_text(pay.get("amount")))
                .sum();
            let total = super::repo_courier::dec_text(due.get("total"));
            let excess_before = (paid_before - total).max(Decimal::ZERO);
            let excess_after = (paid_before + amount - total).max(Decimal::ZERO);
            let marginal = round2(excess_after - excess_before);
            if marginal > Decimal::ZERO {
                sqlx::query(
                    "INSERT INTO \"CustomerCreditEntry\" (tenant_id, id, \
                     \"customerId\", \"orderId\", \"paymentId\", amount, \
                     reason, \"createdBy\", \"createdAt\") VALUES \
                     ($1::uuid, gen_random_uuid(), $2, $3, $4, \
                     $5::numeric, $6, NULL, (now() AT TIME ZONE 'UTC'))",
                )
                .bind(tenant_id)
                .bind(&customer_id)
                .bind(order_id)
                .bind(&payment_id)
                .bind(marginal.to_string())
                .bind(format!("overpayment:{order_id}"))
                .execute(&mut *conn)
                .await
                .map_err(db_err)?;
            }
        }
    }
    Ok(())
}
