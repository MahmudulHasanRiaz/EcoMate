//! Verify money closure (split from repo.rs, <600 lines).

use rust_decimal::Decimal;
use serde_json::Value;
use sqlx::{PgConnection, Row};
use uuid::Uuid;

use super::dto::{ApiError, dec_text, round2};
use super::repo::{Bind, NOW, db_err, grant_overpay, payment_json, rows_json, text};

/// PUT /api/payments/:id/verify money closure.
pub(crate) async fn verify_payment(
    conn: &mut PgConnection,
    tenant_id: Uuid,
    id: &str,
    target_status: &str,
    notes: Option<&str>,
    fee_amount: Option<Decimal>,
    user_id: &str,
) -> Result<Value, ApiError> {
    async fn load(
        conn: &mut PgConnection,
        tenant_id: Uuid,
        id: &str,
    ) -> Result<Option<sqlx::postgres::PgRow>, ApiError> {
        sqlx::query(
            "SELECT id, \"orderId\", status::text AS status, \
             \"recordedBy\", amount::text AS amount, notes \
             FROM \"Payment\" WHERE tenant_id = $1::uuid AND id = $2 LIMIT 1",
        )
        .bind(tenant_id)
        .bind(id)
        .fetch_optional(&mut *conn)
        .await
        .map_err(db_err)
    }
    let payment = load(conn, tenant_id, id).await?;
    let Some(payment) = payment else {
        return Err(ApiError::not_found("Payment not found"));
    };
    if payment.get::<String, _>("status") == "VOID" {
        return Err(ApiError::bad(
            "VOID payments cannot be verified (void rows are terminal)",
        ));
    }
    if target_status != "PAID" && target_status != "FAILED" {
        return Err(ApiError::bad(
            "Only PAID or FAILED can be set via verification (refunds use the refund path)",
        ));
    }
    if payment.get::<Option<String>, _>("recordedBy").as_deref()
        == Some(&format!("staff:{user_id}"))
    {
        return Err(ApiError::forbidden("Staff cannot approve their own entry"));
    }
    let order_id: String = payment.get("orderId");
    sqlx::query("SELECT id FROM \"Order\" WHERE tenant_id = $1::uuid AND id = $2 FOR UPDATE")
        .bind(tenant_id)
        .bind(&order_id)
        .fetch_optional(&mut *conn)
        .await
        .map_err(db_err)?;
    // Re-read after lock: exactly-once grant on double-verify.
    let fresh = load(conn, tenant_id, id).await?.unwrap_or(payment);
    let fresh_status: String = fresh.get("status");
    let fresh_notes: Option<String> = fresh.get("notes");
    let mut binds = vec![
        Bind::Tenant(tenant_id),
        text(Some(id)),
        text(Some(target_status)),
        text(Some(user_id)),
        text(notes.or(fresh_notes.as_deref())),
    ];
    let fee_set = if let Some(fee) = fee_amount {
        binds.push(text(Some(&round2(fee).to_string())));
        format!(", \"feeAmount\" = ${}::numeric", binds.len())
    } else {
        String::new()
    };
    let rows = rows_json(
        conn,
        format!(
            "UPDATE \"Payment\" p SET status = $3::\"PaymentStatus\", \
             \"verifiedBy\" = $4, \"verifiedAt\" = {NOW}, \
             \"verificationSource\" = 'manual', notes = $5{fee_set} \
             WHERE p.tenant_id = $1::uuid AND p.id = $2 \
             RETURNING {} AS j",
            payment_json("p")
        ),
        binds,
    )
    .await?;
    let updated = rows
        .into_iter()
        .next()
        .ok_or_else(|| ApiError::not_found("Payment not found"))?;
    let total_paid: String = sqlx::query_scalar(
        "SELECT COALESCE(SUM(amount), 0)::text FROM \"Payment\" \
         WHERE tenant_id = $1::uuid AND \"orderId\" = $2 \
         AND status = 'PAID'::\"PaymentStatus\"",
    )
    .bind(tenant_id)
    .bind(&order_id)
    .fetch_one(&mut *conn)
    .await
    .map_err(db_err)?;
    let total_paid = dec_text(Some(total_paid));
    let order = sqlx::query(
        "SELECT total::text AS total, \"customerId\" FROM \"Order\" \
         WHERE tenant_id = $1::uuid AND id = $2 LIMIT 1",
    )
    .bind(tenant_id)
    .bind(&order_id)
    .fetch_optional(&mut *conn)
    .await
    .map_err(db_err)?;
    let order_total = order
        .as_ref()
        .map(|o| dec_text(o.get("total")))
        .unwrap_or(Decimal::ZERO);
    if target_status == "PAID"
        && fresh_status != "PAID"
        && let Some(customer) = order
            .as_ref()
            .and_then(|o| o.get::<Option<String>, _>("customerId"))
    {
        let amount = dec_text(fresh.get("amount"));
        grant_overpay(
            conn,
            tenant_id,
            &customer,
            &order_id,
            id,
            order_total,
            total_paid - amount,
            amount,
        )
        .await?;
    }
    let payment_status = if total_paid == Decimal::ZERO {
        "PAYMENT_PENDING"
    } else if total_paid >= order_total {
        "PAID"
    } else {
        "PARTIAL_PAID"
    };
    sqlx::query(
        "UPDATE \"Order\" SET \"paymentStatus\" = $3::\"PaymentStatus\", \
         \"updatedAt\" = (now() AT TIME ZONE 'UTC') \
         WHERE tenant_id = $1::uuid AND id = $2",
    )
    .bind(tenant_id)
    .bind(&order_id)
    .bind(payment_status)
    .execute(&mut *conn)
    .await
    .map_err(db_err)?;
    Ok(updated)
}
