//! SQL only. Every query carries tenant_id predicate (RLS second line);
//! Decimal columns read ::text exact, mirroring Node Drizzle repos.

use ecomate_core::error::HttpError;
use serde_json::{Value, json};
use sqlx::{PgConnection, Row};

/// One order by id within tenant, in the SAME rich shape as the
/// list row (status object, items, payments, dispatches, dates,
/// shippingCharge). The previous 12-column subset left the detail
/// page/print invoice with Invalid Date / NaN / empty items even
/// when the query itself succeeded.
pub async fn get_order(
    conn: &mut PgConnection,
    tenant_id: &str,
    id: &str,
) -> Result<Value, HttpError> {
    let sql = format!(
        "SELECT {} AS j FROM \"Order\" o \
         LEFT JOIN \"OrderStatus\" st \
           ON st.tenant_id = $1::uuid AND st.id = o.\"statusId\" \
         LEFT JOIN \"User\" u \
           ON u.tenant_id = $1::uuid AND u.id = o.\"assignedToId\" \
         LEFT JOIN \"OrderEditLock\" el \
           ON el.tenant_id = $1::uuid AND el.\"orderId\" = o.id \
         LEFT JOIN \"User\" lu \
           ON lu.tenant_id = $1::uuid AND lu.id = el.\"userId\" \
         WHERE o.tenant_id = $1::uuid AND o.id = $2 LIMIT 1",
        super::repo_list::list_row_json()
    );
    let row: Option<Value> = sqlx::query_scalar(sqlx::AssertSqlSafe(sql.as_str()))
        .bind(tenant_id)
        .bind(id)
        .fetch_optional(conn)
        .await
        .map_err(|e| {
            tracing::error!(error = %e, "order detail query failed");
            HttpError::internal()
        })?;
    let now_iso = time::OffsetDateTime::now_utc()
        .format(&time::format_description::well_known::Rfc3339)
        .unwrap_or_default();
    row.map(|r| super::repo_list::transform_list_row(r, &now_iso))
        .ok_or_else(|| HttpError::not_found("Order not found"))
}

/// Coupon row by code within tenant (validate path, no lock).
pub async fn find_coupon(
    conn: &mut PgConnection,
    tenant_id: &str,
    code: &str,
) -> Result<Option<sqlx::postgres::PgRow>, HttpError> {
    sqlx::query(
        "SELECT c.id, c.code, c.type, c.value::text AS value, \
                c.\"minOrderValue\"::text AS \"minOrderValue\", \
                c.\"percentageCap\"::text AS \"percentageCap\", \
                c.\"isActive\", c.\"maxUses\", c.\"usedCount\", \
                c.\"maxUsesPerCustomer\", \
                (c.\"expiresAt\" IS NOT NULL AND now() > c.\"expiresAt\") AS expired, \
                (c.\"startsAt\" IS NOT NULL AND now() < c.\"startsAt\") AS not_started \
         FROM \"Coupon\" c WHERE c.tenant_id = $1::uuid AND c.code = $2 LIMIT 1",
    )
    .bind(tenant_id)
    .bind(code)
    .fetch_optional(conn)
    .await
    .map_err(|_| HttpError::internal())
}

/// Per-customer coupon usage count.
pub async fn coupon_usage_count(
    conn: &mut PgConnection,
    tenant_id: &str,
    coupon_id: &str,
    customer_key: &str,
) -> Result<i64, HttpError> {
    sqlx::query_scalar::<_, i64>(
        "SELECT count(*) FROM \"CouponUsage\" \
         WHERE tenant_id = $1::uuid AND \"couponId\" = $2 AND \"userId\" = $3",
    )
    .bind(tenant_id)
    .bind(coupon_id)
    .bind(customer_key)
    .fetch_one(conn)
    .await
    .map_err(|_| HttpError::internal())
}

/// Staff customer list page, newest first.
pub async fn list_customers(
    conn: &mut PgConnection,
    tenant_id: &str,
    limit: i64,
    offset: i64,
) -> Result<Vec<Value>, HttpError> {
    let rows = sqlx::query(
        "SELECT cp.id, cp.name, cp.email, cp.phone \
         FROM \"CustomerProfile\" cp WHERE cp.tenant_id = $1::uuid \
         ORDER BY cp.\"createdAt\" DESC LIMIT $2 OFFSET $3",
    )
    .bind(tenant_id)
    .bind(limit)
    .bind(offset)
    .fetch_all(conn)
    .await
    .map_err(|_| HttpError::internal())?;
    Ok(rows
        .iter()
        .map(|r| {
            json!({
                "id": r.try_get::<String, _>("id").unwrap_or_default(),
                "name": r.try_get::<Option<String>, _>("name").ok().flatten(),
                "email": r.try_get::<Option<String>, _>("email").ok().flatten(),
                "phone": r.try_get::<Option<String>, _>("phone").ok().flatten(),
            })
        })
        .collect())
}

#[cfg(test)]
mod tests {
    #[test]
    fn detail_shape_carries_dates_items_and_shipping() {
        let j = super::super::repo_list::list_row_json();
        for key in [
            "'createdAt'",
            "'items'",
            "'shippingCharge'",
            "'status'",
            "'payments'",
            "'dispatches'",
            "'timeline'",
        ] {
            assert!(j.contains(key), "detail shape missing {key}");
        }
        assert!(!j.contains("orderNumber"));
        assert!(!j.contains("paymentMethod"));
    }
}
