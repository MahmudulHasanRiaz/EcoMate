//! Order-create legs 18-21: checkout-lead SUPERSEDE, staff partial
//! advance payment, lead CONVERTED, coupon usedCount + usage row.
//! Order preserved exactly (supersede before convert).

use ecomate_core::error::HttpError;
use ecomate_domain::orders::normalize_phone;
use rust_decimal::Decimal;
use sqlx::{PgConnection, Row};
use uuid::Uuid;

use super::create::{OrderActor, Prepared};
use super::create_repo as repo;
use super::create_write::{NOW, bad, persist};

#[allow(clippy::too_many_arguments)]
pub(super) async fn post_insert(
    conn: &mut PgConnection,
    tid: &str,
    prep: &Prepared,
    actor: &OrderActor,
    order_id: &str,
    phone: &Option<String>,
    partial: Option<Decimal>,
    coupon_id: &Option<String>,
    eff_monetary: Decimal,
) -> Result<(), HttpError> {
    let dto = &prep.dto;
    // Leg 18: checkoutLead SUPERSEDE (ctxId OR phone+window).
    if dto.tracking_session_id.is_some() || dto.guest_phone.is_some() || dto.customer_id.is_some() {
        let mut phones: Vec<String> = vec![];
        if let Some(p) = &dto.guest_phone {
            phones.push(p.clone());
        }
        if let Some(cid) = &dto.customer_id {
            let row = sqlx::query(
                "SELECT cp.phone FROM \"CustomerProfile\" cp WHERE cp.tenant_id = $1::uuid AND cp.id = $2 LIMIT 1",
            )
            .bind(tid)
            .bind(cid)
            .fetch_optional(&mut *conn)
            .await
            .map_err(|_| HttpError::internal())?;
            if let Some(p) =
                row.and_then(|r| r.try_get::<Option<String>, _>("phone").ok().flatten())
            {
                phones.push(p);
            }
        }
        phones.sort();
        phones.dedup();
        let lead_settings = repo::settings(
            &mut *conn,
            tid,
            &["checkout_lead_supersede_phone_window_days"],
        )
        .await?;
        let window_days: i64 = lead_settings
            .get("checkout_lead_supersede_phone_window_days")
            .and_then(|v| v.parse().ok())
            .unwrap_or(7)
            .max(0);
        sqlx::query(sqlx::AssertSqlSafe(format!(
            "UPDATE \"CheckoutLead\" cl SET status = 'SUPERSEDED', \"updatedAt\" = {NOW} \
             WHERE cl.tenant_id = $1::uuid AND cl.status = 'PENDING' AND \
             (($2::text IS NOT NULL AND cl.\"ctxId\" = $2) OR \
              (cl.phone = ANY($3::text[]) AND cl.\"lastSeenAt\" >= now() - ($4::bigint * interval '1 day')))"
        )))
        .bind(tid)
        .bind(&dto.tracking_session_id)
        .bind(&phones)
        .bind(window_days)
        .execute(&mut *conn)
        .await
        .map_err(|_| HttpError::internal())?;
    }
    // Leg 19: staff partial advance payment.
    if prep.is_staff
        && dto.payment_option_type.as_deref() == Some("PARTIAL_PAYMENT")
        && let Some(p) = partial
        && p > Decimal::ZERO
    {
        let gateway_code = dto.gateway_code.clone().unwrap_or_else(|| "cash".into());
        let gw = sqlx::query(
            "SELECT g.\"accountId\" FROM \"PaymentGateway\" g WHERE g.tenant_id = $1::uuid AND g.code = $2 LIMIT 1",
        )
        .bind(tid)
        .bind(&gateway_code)
        .fetch_optional(&mut *conn)
        .await
        .map_err(|_| HttpError::internal())?;
        if dto.gateway_code.is_some() && gw.is_none() {
            return Err(bad("Selected payment gateway is not available"));
        }
        let account_id = dto.account_id.clone().or_else(|| {
            gw.and_then(|r| r.try_get::<Option<String>, _>("accountId").ok().flatten())
        });
        sqlx::query(sqlx::AssertSqlSafe(format!(
            "INSERT INTO \"Payment\" (tenant_id, id, \"orderId\", \"gatewayCode\", amount, \
             \"accountId\", status, \"verifiedAt\", \"verifiedBy\", notes, \"recordedAt\", \"createdAt\") \
             VALUES ($1::uuid,$2,$3,$4,$5::numeric,$6,'PAID'::\"PaymentStatus\",{NOW},$7, \
             'Advance payment collected during order creation',{NOW},{NOW})"
        )))
        .bind(tid)
        .bind(Uuid::new_v4().to_string())
        .bind(order_id)
        .bind(&gateway_code)
        .bind(persist(p))
        .bind(&account_id)
        .bind(&actor.user_id)
        .execute(&mut *conn)
        .await
        .map_err(repo::map_pg)?;
    }
    // Leg 20: checkoutLead CONVERTED by phone (unbounded).
    let phone_to_close = dto.guest_phone.clone().or_else(|| phone.clone());
    if let Some(p) = &phone_to_close {
        sqlx::query(sqlx::AssertSqlSafe(format!(
            "UPDATE \"CheckoutLead\" cl SET status = 'CONVERTED', \"convertedOrderId\" = $3, \
             \"convertedAt\" = {NOW}, \"updatedAt\" = {NOW} \
             WHERE cl.tenant_id = $1::uuid AND cl.phone = $2 AND cl.status = 'PENDING'"
        )))
        .bind(tid)
        .bind(p)
        .bind(order_id)
        .execute(&mut *conn)
        .await
        .map_err(|_| HttpError::internal())?;
    }
    // Leg 21: coupon usedCount + usage row.
    if let Some(cid) = &coupon_id {
        let updated = sqlx::query(sqlx::AssertSqlSafe(format!(
            "UPDATE \"Coupon\" c SET \"usedCount\" = c.\"usedCount\" + 1, \"updatedAt\" = {NOW} \
             WHERE c.tenant_id = $1::uuid AND c.id = $2 RETURNING c.id"
        )))
        .bind(tid)
        .bind(cid)
        .fetch_optional(&mut *conn)
        .await
        .map_err(|_| HttpError::internal())?;
        if updated.is_none() {
            return Err(HttpError::coded_db("P2025", "Coupon"));
        }
        let user_key = dto.customer_id.clone().or_else(|| {
            dto.guest_phone
                .as_deref()
                .and_then(normalize_phone)
                .map(|n| format!("guest:{n}"))
        });
        sqlx::query(sqlx::AssertSqlSafe(format!(
            "INSERT INTO \"CouponUsage\" (tenant_id, id, \"couponId\", \"orderId\", \"userId\", discount, \"usedAt\") \
             VALUES ($1::uuid,$2,$3,$4,$5,$6::numeric,{NOW})"
        )))
        .bind(tid)
        .bind(Uuid::new_v4().to_string())
        .bind(cid)
        .bind(order_id)
        .bind(&user_key)
        .bind(persist(eff_monetary))
        .execute(&mut *conn)
        .await
        .map_err(repo::map_pg)?;
    }
    Ok(())
}
