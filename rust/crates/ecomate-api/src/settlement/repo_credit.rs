//! Wave 18 apply-credit money closure. Node evidence:
//! customer-credit-drizzle.repository.ts applyCredit (order
//! lock -> customer lock -> clamp min(requested,balance,due),
//! PAID customer_credit payment + negative entry, exact Decimal).

use rust_decimal::Decimal;
use serde_json::{Value, json};
use sqlx::{PgConnection, Row};
use uuid::Uuid;

use ecomate_core::error::HttpError;

use super::dto::ApiError;
use super::repo::db_err;
use super::repo_courier::{Bind, TS, dec_text, num, round2, rows_json, text};
use super::repo_courier_write::not_found;

/// POST /api/orders/:id/apply-credit (applyCredit money closure:
/// order lock -> customer lock -> clamp min(req,balance,due)).
pub async fn apply_credit(
    conn: &mut PgConnection,
    tenant_id: Uuid,
    order_id: &str,
    requested: Decimal,
    user_id: &str,
) -> Result<Value, ApiError> {
    sqlx::query("SELECT id FROM \"Order\" WHERE tenant_id = $1::uuid AND id = $2 FOR UPDATE")
        .bind(tenant_id)
        .bind(order_id)
        .fetch_optional(&mut *conn)
        .await
        .map_err(db_err)?;
    let order = sqlx::query(
        "SELECT id, \"customerId\", total::text AS total, \
         \"paymentStatus\"::text AS \"paymentStatus\" FROM \"Order\" \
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
    let customer_id: Option<String> = order.get("customerId");
    let Some(customer_id) = customer_id else {
        return Err(ApiError::bad(
            "Order has no customer — credit cannot be applied",
        ));
    };
    let payments = sqlx::query(
        "SELECT amount::text AS amount, status::text AS status, \
         \"gatewayCode\", \"appliedCreditAmount\"::text AS applied \
         FROM \"Payment\" WHERE tenant_id = $1::uuid AND \"orderId\" = $2",
    )
    .bind(tenant_id)
    .bind(order_id)
    .fetch_all(&mut *conn)
    .await
    .map_err(db_err)?;
    sqlx::query(
        "SELECT id FROM \"CustomerProfile\" \
         WHERE tenant_id = $1::uuid AND id = $2 FOR UPDATE",
    )
    .bind(tenant_id)
    .bind(&customer_id)
    .fetch_optional(&mut *conn)
    .await
    .map_err(db_err)?;
    let balance: String = sqlx::query_scalar(
        "SELECT COALESCE(SUM(amount), 0)::text FROM \"CustomerCreditEntry\" \
         WHERE tenant_id = $1::uuid AND \"customerId\" = $2",
    )
    .bind(tenant_id)
    .bind(&customer_id)
    .fetch_one(&mut *conn)
    .await
    .map_err(db_err)?;
    let balance = dec_text(Some(balance));
    let (mut paid, mut credit, mut has_paid) = (Decimal::ZERO, Decimal::ZERO, false);
    for p in &payments {
        if p.get::<String, _>("status") != "PAID" {
            continue;
        }
        if p.get::<Option<String>, _>("gatewayCode").as_deref() == Some("courier_settlement") {
            continue;
        }
        has_paid = true;
        paid += dec_text(p.get("amount"));
        credit += dec_text(p.get("applied"));
    }
    let row_less_paid =
        order.get::<Option<String>, _>("paymentStatus").as_deref() == Some("PAID") && !has_paid;
    let due = if row_less_paid {
        Decimal::ZERO
    } else {
        (dec_text(order.get("total")) - paid - credit).max(Decimal::ZERO)
    };
    if due <= Decimal::ZERO {
        return Err(ApiError::bad(
            "Order has no outstanding due — credit cannot be applied",
        ));
    }
    let use_amount = round2(requested.min(balance).min(due));
    if use_amount <= Decimal::ZERO {
        return Err(ApiError::bad("No credit available"));
    }
    let payment = rows_json(
        conn,
        format!(
            "INSERT INTO \"Payment\" AS p (tenant_id, id, \"orderId\", \"gatewayCode\", \
         \"accountId\", amount, \"transactionId\", \"providerPaymentId\", \
         screenshot, account, \"recordedBy\", \"submittedBy\", \"recordedAt\", \
         status, \"verifiedBy\", \"verifiedAt\", \"verificationSource\", notes, \
         \"feeAmount\", \"sourceOrderId\", \"appliedCreditAmount\", \
         \"sourcePaymentId\", \"journalEntryId\", \"reversalJournalEntryId\", \
         \"createdAt\") VALUES ($1::uuid, gen_random_uuid(), $2, \
         'customer_credit', NULL, $3::numeric, NULL, NULL, NULL, \
         'customer_credit', $4, $4, (now() AT TIME ZONE 'UTC'), \
         'PAID'::\"PaymentStatus\", $5, (now() AT TIME ZONE 'UTC'), NULL, \
         NULL, NULL, NULL, NULL, NULL, NULL, NULL, \
         (now() AT TIME ZONE 'UTC')) RETURNING {} AS j",
            payment_json("p")
        ),
        vec![
            Bind::Tenant(tenant_id),
            text(Some(order_id)),
            text(Some(&use_amount.to_string())),
            text(Some(&format!("staff:{user_id}"))),
            text(Some(user_id)),
        ],
    )
    .await?;
    let payment = payment
        .into_iter()
        .next()
        .ok_or_else(|| ApiError(HttpError::internal()))?;
    let payment_id = payment
        .get("id")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_string();
    let entry = rows_json(
        conn,
        format!(
            "INSERT INTO \"CustomerCreditEntry\" AS e (tenant_id, id, \"customerId\", \
         \"orderId\", \"paymentId\", amount, reason, \"createdBy\", \"createdAt\") \
         VALUES ($1::uuid, gen_random_uuid(), $2, $3, $4, $5::numeric, $6, \
         $7, (now() AT TIME ZONE 'UTC')) RETURNING {} AS j",
            entry_json("e")
        ),
        vec![
            Bind::Tenant(tenant_id),
            text(Some(&customer_id)),
            text(Some(order_id)),
            text(Some(&payment_id)),
            text(Some(&(-use_amount).to_string())),
            text(Some(&format!("applied:{order_id}"))),
            text(Some(user_id)),
        ],
    )
    .await?;
    Ok(json!({"payment": payment,
        "entry": entry.into_iter().next().unwrap_or(Value::Null),
        "applied": num(use_amount),
        "balance": num(round2(balance - use_amount))}))
}

fn payment_json(a: &str) -> String {
    format!(
        "jsonb_build_object('tenantId',{a}.tenant_id,'id',{a}.id,\
     'orderId',{a}.\"orderId\",'gatewayCode',{a}.\"gatewayCode\",\
     'accountId',{a}.\"accountId\",'amount',{a}.amount::text,\
     'transactionId',{a}.\"transactionId\",\
     'providerPaymentId',{a}.\"providerPaymentId\",\
     'screenshot',{a}.screenshot,'account',{a}.account,\
     'recordedBy',{a}.\"recordedBy\",'submittedBy',{a}.\"submittedBy\",\
     'recordedAt',to_char({a}.\"recordedAt\",{TS}),\
     'status',{a}.status::text,'verifiedBy',{a}.\"verifiedBy\",\
     'verifiedAt',to_char({a}.\"verifiedAt\",{TS}),\
     'verificationSource',{a}.\"verificationSource\",'notes',{a}.notes,\
     'feeAmount',{a}.\"feeAmount\"::text,'sourceOrderId',{a}.\"sourceOrderId\",\
     'appliedCreditAmount',{a}.\"appliedCreditAmount\"::text,\
     'sourcePaymentId',{a}.\"sourcePaymentId\",\
     'journalEntryId',{a}.\"journalEntryId\",\
     'reversalJournalEntryId',{a}.\"reversalJournalEntryId\",\
     'createdAt',to_char({a}.\"createdAt\",{TS}))"
    )
}

fn entry_json(a: &str) -> String {
    format!(
        "jsonb_build_object('tenantId',{a}.tenant_id,'id',{a}.id,\
     'customerId',{a}.\"customerId\",'orderId',{a}.\"orderId\",\
     'paymentId',{a}.\"paymentId\",'amount',{a}.amount::text,\
     'reason',{a}.reason,'createdBy',{a}.\"createdBy\",\
     'createdAt',to_char({a}.\"createdAt\",{TS}))"
    )
}
