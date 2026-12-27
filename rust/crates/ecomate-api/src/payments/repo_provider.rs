//! Provider (bKash PGW / PipraPay) SQL legs. Node evidence:
//! pgw-claim-drizzle.repository.ts (reserve/bind/mark-failed/
//! settle claim), payment-account.ts assertGatewayUsableOnSurface.
//! Reserve PENDING under order lock and COMMIT before provider
//! call; settle is conditional PENDING->PAID claim (exactly once).
//! Credentials are read only into the internal config struct for
//! the provider call — never returned, never logged.

use rust_decimal::Decimal;
use sqlx::{AssertSqlSafe, PgConnection, Row};
use uuid::Uuid;

use super::dto::{ApiError, dec_text, round2};
use super::repo::{NOW, db_err};
use ecomate_core::error::HttpError;

/// Internal gateway config (credentials never leave service).
pub(crate) struct GatewayConfig {
    pub enabled: bool,
    pub mode: String,
    pub credentials: serde_json::Value,
}

pub(crate) async fn gateway_config(
    conn: &mut PgConnection,
    tenant_id: Uuid,
    code: &str,
) -> Result<Option<GatewayConfig>, ApiError> {
    let row = sqlx::query(
        "SELECT enabled, mode, credentials FROM \"PaymentGateway\" \
         WHERE tenant_id = $1::uuid AND code = $2 LIMIT 1",
    )
    .bind(tenant_id)
    .bind(code)
    .fetch_optional(&mut *conn)
    .await
    .map_err(db_err)?;
    Ok(row.map(|r| GatewayConfig {
        enabled: r.get("enabled"),
        mode: r.get("mode"),
        credentials: r
            .get::<Option<serde_json::Value>, _>("credentials")
            .unwrap_or(serde_json::Value::Null),
    }))
}

/// assertGatewayUsableOnSurface (storefront): unknown legacy code
/// passes; disabled / surface-hidden = exact Node 400s.
pub(crate) async fn assert_usable_on_storefront(
    conn: &mut PgConnection,
    tenant_id: Uuid,
    code: &str,
) -> Result<(), ApiError> {
    let row = sqlx::query(
        "SELECT name, enabled, \"showOnStorefront\" FROM \"PaymentGateway\" \
         WHERE tenant_id = $1::uuid \
         AND (code = $2 OR lower(code) = lower($2)) \
         ORDER BY (code = $2) DESC, id ASC LIMIT 1",
    )
    .bind(tenant_id)
    .bind(code)
    .fetch_optional(&mut *conn)
    .await
    .map_err(db_err)?;
    let Some(row) = row else { return Ok(()) };
    let name: String = row.get("name");
    if !row.get::<bool, _>("enabled") {
        return Err(ApiError::bad(format!(
            "Payment gateway \"{name}\" is disabled."
        )));
    }
    if !row.get::<bool, _>("showOnStorefront") {
        return Err(ApiError::bad(format!(
            "Payment gateway \"{name}\" is not available on the EcoMate Website."
        )));
    }
    Ok(())
}

/// Reserved PENDING payment + order facts for provider create.
pub(crate) struct Reserved {
    pub payment_id: String,
    pub amount: Decimal,
    pub order_id: String,
    pub email: String,
    pub full_name: String,
    pub mobile: String,
}

/// Reserve tx: order FOR UPDATE, ownership/outstanding checks
/// (exact Decimal, Node used Number — poisha-exact here), insert
/// PENDING. `require_email` = PipraPay leg.
#[allow(clippy::too_many_arguments)]
pub(crate) async fn reserve_payment(
    conn: &mut PgConnection,
    tenant_id: Uuid,
    order_id: &str,
    gateway_code: &str,
    user_id: Option<&str>,
    token: Option<&str>,
    email_override: Option<&str>,
    require_email: bool,
) -> Result<Reserved, ApiError> {
    let order = sqlx::query(
        "SELECT id, total::text AS total, \"viewToken\", \"customerId\", \
         \"guestName\", \"guestPhone\", \"customerEmail\", \
         \"customerFirstName\", \"customerLastName\", \"customerPhone\" \
         FROM \"Order\" WHERE tenant_id = $1::uuid AND id = $2 FOR UPDATE",
    )
    .bind(tenant_id)
    .bind(order_id)
    .fetch_optional(&mut *conn)
    .await
    .map_err(db_err)?;
    let Some(order) = order else {
        return Err(ApiError::not_found("Order not found"));
    };
    let customer_id: Option<String> = order.get("customerId");
    let view_token: Option<String> = order.get("viewToken");
    let owns = user_id.is_some() && customer_id.as_deref() == user_id;
    let token_ok = token.is_some_and(|t| !t.is_empty() && view_token.as_deref() == Some(t));
    if !owns && !token_ok {
        return Err(ApiError::not_found("Order not found"));
    }
    let email = email_override
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .or_else(|| order.get::<Option<String>, _>("customerEmail"))
        .unwrap_or_default();
    if require_email && email.trim().is_empty() {
        return Err(ApiError::bad("Email is required for PipraPay payment"));
    }
    let payments = sqlx::query(
        "SELECT amount::text AS amount, status::text AS status \
         FROM \"Payment\" WHERE tenant_id = $1::uuid AND \"orderId\" = $2",
    )
    .bind(tenant_id)
    .bind(order_id)
    .fetch_all(&mut *conn)
    .await
    .map_err(db_err)?;
    let paid_or_pending: Decimal = payments
        .iter()
        .filter(|p| matches!(p.get::<String, _>("status").as_str(), "PAID" | "PENDING"))
        .map(|p| dec_text(p.get("amount")))
        .sum();
    let outstanding = round2(dec_text(order.get("total")) - paid_or_pending);
    if outstanding <= Decimal::ZERO {
        return Err(ApiError::bad("Order is already fully paid"));
    }
    let payment_id = Uuid::new_v4().to_string();
    sqlx::query(AssertSqlSafe(format!(
        "INSERT INTO \"Payment\" (tenant_id, id, \"orderId\", \"gatewayCode\", \
         amount, status, \"recordedAt\", \"createdAt\") \
         VALUES ($1::uuid, $2, $3, $4, $5::numeric, \
                 'PENDING'::\"PaymentStatus\", {NOW}, {NOW})"
    )))
    .bind(tenant_id)
    .bind(&payment_id)
    .bind(order_id)
    .bind(gateway_code)
    .bind(outstanding.to_string())
    .execute(&mut *conn)
    .await
    .map_err(db_err)?;
    let full_name = order
        .get::<Option<String>, _>("guestName")
        .filter(|s| !s.trim().is_empty())
        .or_else(|| {
            let first = order.get::<Option<String>, _>("customerFirstName");
            let last = order.get::<Option<String>, _>("customerLastName");
            let joined = [first, last]
                .into_iter()
                .flatten()
                .collect::<Vec<_>>()
                .join(" ");
            (!joined.trim().is_empty()).then_some(joined)
        })
        .unwrap_or_else(|| "Customer".to_string());
    let mobile = order
        .get::<Option<String>, _>("guestPhone")
        .or_else(|| order.get::<Option<String>, _>("customerPhone"))
        .unwrap_or_default();
    Ok(Reserved {
        payment_id,
        amount: outstanding,
        order_id: order_id.to_string(),
        email,
        full_name,
        mobile,
    })
}

pub(crate) async fn mark_failed(
    conn: &mut PgConnection,
    tenant_id: Uuid,
    payment_id: &str,
) -> Result<(), ApiError> {
    sqlx::query(
        "UPDATE \"Payment\" SET status = 'FAILED'::\"PaymentStatus\" \
         WHERE tenant_id = $1::uuid AND id = $2",
    )
    .bind(tenant_id)
    .bind(payment_id)
    .execute(&mut *conn)
    .await
    .map_err(db_err)?;
    Ok(())
}

pub(crate) async fn bind_provider_id(
    conn: &mut PgConnection,
    tenant_id: Uuid,
    payment_id: &str,
    provider_payment_id: &str,
) -> Result<(), ApiError> {
    let done = sqlx::query(
        "UPDATE \"Payment\" SET \"providerPaymentId\" = $3 \
         WHERE tenant_id = $1::uuid AND id = $2",
    )
    .bind(tenant_id)
    .bind(payment_id)
    .bind(provider_payment_id)
    .execute(&mut *conn)
    .await
    .map_err(db_err)?;
    if done.rows_affected() == 0 {
        return Err(ApiError(HttpError::new(500, "Payment binding failed")));
    }
    Ok(())
}

/// Pending row facts for provider-verified settle checks.
pub(crate) struct PendingPayment {
    pub id: String,
    pub order_id: String,
    pub amount: Decimal,
}

pub(crate) async fn find_pending(
    conn: &mut PgConnection,
    tenant_id: Uuid,
    provider_payment_id: &str,
) -> Result<Option<PendingPayment>, ApiError> {
    let row = sqlx::query(
        "SELECT id, \"orderId\", amount::text AS amount FROM \"Payment\" \
         WHERE tenant_id = $1::uuid AND \"providerPaymentId\" = $2 \
         AND status = 'PENDING'::\"PaymentStatus\" LIMIT 1",
    )
    .bind(tenant_id)
    .bind(provider_payment_id)
    .fetch_optional(&mut *conn)
    .await
    .map_err(db_err)?;
    Ok(row.map(|r| PendingPayment {
        id: r.get("id"),
        order_id: r.get("orderId"),
        amount: dec_text(r.get("amount")),
    }))
}

/// Settle outcome (Node SettleOutcome).
pub(crate) enum SettleOutcome {
    Paid {
        order_id: String,
        view_token: Option<String>,
    },
    Duplicate,
    Unknown,
}

/// Conditional PENDING->PAID claim + order paymentStatus, one tx.
/// Caller already verified provider amount/currency/reference
/// against the pending row (outside tx, no external call inside).
pub(crate) async fn settle_claim(
    conn: &mut PgConnection,
    tenant_id: Uuid,
    pending: &PendingPayment,
    final_gateway_code: &str,
    transaction_id: Option<&str>,
) -> Result<SettleOutcome, ApiError> {
    let claimed = sqlx::query(AssertSqlSafe(format!(
        "UPDATE \"Payment\" SET status = 'PAID'::\"PaymentStatus\", \
         \"transactionId\" = $3, \"gatewayCode\" = $4, \
         \"verifiedAt\" = {NOW}, \"verificationSource\" = 'auto' \
         WHERE tenant_id = $1::uuid AND id = $2 \
         AND status = 'PENDING'::\"PaymentStatus\""
    )))
    .bind(tenant_id)
    .bind(&pending.id)
    .bind(transaction_id)
    .bind(final_gateway_code)
    .execute(&mut *conn)
    .await
    .map_err(db_err)?;
    if claimed.rows_affected() == 0 {
        return Ok(SettleOutcome::Duplicate);
    }
    let total_paid: String = sqlx::query_scalar(
        "SELECT COALESCE(SUM(amount), 0)::text FROM \"Payment\" \
         WHERE tenant_id = $1::uuid AND \"orderId\" = $2 \
         AND status = 'PAID'::\"PaymentStatus\"",
    )
    .bind(tenant_id)
    .bind(&pending.order_id)
    .fetch_one(&mut *conn)
    .await
    .map_err(db_err)?;
    let total_paid = dec_text(Some(total_paid));
    let order = sqlx::query(
        "SELECT total::text AS total, \"viewToken\" FROM \"Order\" \
         WHERE tenant_id = $1::uuid AND id = $2 LIMIT 1",
    )
    .bind(tenant_id)
    .bind(&pending.order_id)
    .fetch_optional(&mut *conn)
    .await
    .map_err(db_err)?;
    let (order_total, view_token) = match &order {
        Some(o) => (
            dec_text(o.get("total")),
            o.get::<Option<String>, _>("viewToken"),
        ),
        None => (Decimal::ZERO, None),
    };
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
    .bind(&pending.order_id)
    .bind(payment_status)
    .execute(&mut *conn)
    .await
    .map_err(db_err)?;
    Ok(SettleOutcome::Paid {
        order_id: pending.order_id.clone(),
        view_token,
    })
}

/// Already-PAID duplicate lookup for callback/return.
pub(crate) async fn find_paid_order(
    conn: &mut PgConnection,
    tenant_id: Uuid,
    provider_payment_id: &str,
) -> Result<Option<String>, ApiError> {
    sqlx::query_scalar(
        "SELECT \"orderId\" FROM \"Payment\" \
         WHERE tenant_id = $1::uuid AND \"providerPaymentId\" = $2 \
         AND status = 'PAID'::\"PaymentStatus\" LIMIT 1",
    )
    .bind(tenant_id)
    .bind(provider_payment_id)
    .fetch_optional(&mut *conn)
    .await
    .map_err(db_err)
}
