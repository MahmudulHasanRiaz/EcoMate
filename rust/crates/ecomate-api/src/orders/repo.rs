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
        super::repo_list::list_row_json(crate::website_commerce::enabled())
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
    website_scope: bool,
) -> Result<Option<sqlx::postgres::PgRow>, HttpError> {
    // Phase 4: website_id selected only when a website context
    // is resolved (dark path never references the Phase 1
    // column, so it is safe before DDL lands).
    let scope_col = if website_scope {
        "c.website_id"
    } else {
        "NULL::uuid"
    };
    sqlx::query(sqlx::AssertSqlSafe(format!(
        "SELECT c.id, c.code, c.type, c.value::text AS value, \
                c.\"minOrderValue\"::text AS \"minOrderValue\", \
                c.\"percentageCap\"::text AS \"percentageCap\", \
                c.\"isActive\", c.\"maxUses\", c.\"usedCount\", \
                c.\"maxUsesPerCustomer\", {scope_col} AS website_id, \
                (c.\"expiresAt\" IS NOT NULL AND now() > c.\"expiresAt\") AS expired, \
                (c.\"startsAt\" IS NOT NULL AND now() < c.\"startsAt\") AS not_started \
         FROM \"Coupon\" c WHERE c.tenant_id = $1::uuid AND c.code = $2 LIMIT 1"
    )))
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

/// Staff customer list page, newest first. Shape mirrors the admin
/// contract (firstName/lastName/phoneNumber/createdAt + pagination
/// meta) — the previous {id,name,email,phone} rows rendered blank
/// name/phone cells and "Page 1 of 0" in the admin (cycle-11).
/// Search matches name/email/phone; `%`/`_` in the term are escaped.
pub async fn list_customers(
    conn: &mut PgConnection,
    tenant_id: &str,
    limit: i64,
    offset: i64,
    search: Option<&str>,
) -> Result<Value, HttpError> {
    let term = search.map(str::trim).filter(|t| !t.is_empty());
    let pattern = term.map(|t| {
        format!(
            "%{}%",
            t.replace('\\', "\\\\")
                .replace('%', "\\%")
                .replace('_', "\\_")
        )
    });
    let rows = sqlx::query(
        "SELECT cp.id,
                COALESCE(NULLIF(cp.name,''), NULLIF(trim(coalesce(u.\"firstName\",'') || ' ' || coalesce(u.\"lastName\",'')),'')) AS name,
                COALESCE(cp.email, u.email) AS email,
                COALESCE(NULLIF(cp.phone,''), u.\"phoneNumber\") AS phone, \
                to_char(cp.\"createdAt\" AT TIME ZONE 'UTC', \
                        'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS created_at, \
                (SELECT count(*) FROM \"Order\" o \
                  WHERE o.tenant_id = $1::uuid AND o.\"customerId\" = cp.id) \
                  AS total_orders, \
                count(*) OVER () AS total \
         FROM \"CustomerProfile\" cp
         LEFT JOIN \"User\" u ON u.tenant_id = $1::uuid
           AND u.id = cp.id
         WHERE cp.tenant_id = $1::uuid \
           AND ($4::text IS NULL OR cp.name ILIKE $4 ESCAPE '\\' \
                OR cp.email ILIKE $4 ESCAPE '\\' \
                OR cp.phone ILIKE $4 ESCAPE '\\' \
                OR u.\"firstName\" ILIKE $4 ESCAPE '\\' \
                OR u.\"lastName\" ILIKE $4 ESCAPE '\\' \
                OR u.email ILIKE $4 ESCAPE '\\' \
                OR u.\"phoneNumber\" ILIKE $4 ESCAPE '\\') \
         ORDER BY cp.\"createdAt\" DESC, cp.id ASC LIMIT $2 OFFSET $3",
    )
    .bind(tenant_id)
    .bind(limit)
    .bind(offset)
    .bind(&pattern)
    .fetch_all(&mut *conn)
    .await
    .map_err(|e| {
        tracing::error!(error = %e, "customers list query failed");
        HttpError::internal()
    })?;
    // count(*) OVER () is absent on an empty page; a page past the end
    // still needs the real total for the pager, so count separately
    // only then.
    let total: i64 = match rows.first() {
        Some(r) => r.try_get("total").unwrap_or(0),
        None if offset > 0 => sqlx::query_scalar(
            "SELECT count(*) FROM \"CustomerProfile\" cp \
             LEFT JOIN \"User\" u ON u.tenant_id = $1::uuid \
               AND u.id = cp.id \
             WHERE cp.tenant_id = $1::uuid \
               AND ($2::text IS NULL OR cp.name ILIKE $2 ESCAPE '\\' \
                    OR cp.email ILIKE $2 ESCAPE '\\' \
                    OR cp.phone ILIKE $2 ESCAPE '\\' \
                    OR u.\"firstName\" ILIKE $2 ESCAPE '\\' \
                    OR u.\"lastName\" ILIKE $2 ESCAPE '\\' \
                    OR u.email ILIKE $2 ESCAPE '\\' \
                    OR u.\"phoneNumber\" ILIKE $2 ESCAPE '\\')",
        )
        .bind(tenant_id)
        .bind(&pattern)
        .fetch_one(conn)
        .await
        .map_err(|_| HttpError::internal())?,
        None => 0,
    };
    let page = if limit > 0 { offset / limit + 1 } else { 1 };
    let total_pages = if limit > 0 {
        (total + limit - 1) / limit
    } else {
        0
    };
    let data: Vec<Value> = rows
        .iter()
        .map(|r| {
            let name: Option<String> = r.try_get("name").ok().flatten();
            let (first, last) = split_customer_name(name.as_deref());
            json!({
                "id": r.try_get::<String, _>("id").unwrap_or_default(),
                "name": name,
                "firstName": first,
                "lastName": last,
                "email": r.try_get::<Option<String>, _>("email").ok().flatten(),
                "phone": r.try_get::<Option<String>, _>("phone").ok().flatten(),
                "phoneNumber": r.try_get::<Option<String>, _>("phone").ok().flatten(),
                "createdAt": r.try_get::<Option<String>, _>("created_at").ok().flatten(),
                "totalOrders": r.try_get::<i64, _>("total_orders").unwrap_or(0),
            })
        })
        .collect();
    Ok(json!({
        "data": data,
        "meta": {
            "total": total,
            "page": page,
            "perPage": limit,
            "totalPages": total_pages,
        },
    }))
}

/// "Ayesha Rahman" -> ("Ayesha", "Rahman"); single word -> (word, "").
fn split_customer_name(name: Option<&str>) -> (String, String) {
    let name = name.unwrap_or("").trim();
    match name.split_once(char::is_whitespace) {
        Some((first, rest)) => (first.to_string(), rest.trim().to_string()),
        None => (name.to_string(), String::new()),
    }
}

#[cfg(test)]
mod tests {
    #[test]
    fn customer_name_splits_for_admin_shape() {
        assert_eq!(
            super::split_customer_name(Some("Ayesha Rahman Khan")),
            ("Ayesha".into(), "Rahman Khan".into())
        );
        assert_eq!(
            super::split_customer_name(Some("Ayesha")),
            ("Ayesha".into(), "".into())
        );
        assert_eq!(super::split_customer_name(None), ("".into(), "".into()));
    }

    #[test]
    fn detail_shape_carries_dates_items_and_shipping() {
        let j = super::super::repo_list::list_row_json(false);
        for key in [
            "'createdAt'",
            "'items'",
            "'shippingCharge'",
            "'status'",
            "'payments'",
            "'dispatches'",
            "'timeline'",
            "'attributeValues'",
        ] {
            assert!(j.contains(key), "detail shape missing {key}");
        }
        assert!(!j.contains("orderNumber"));
        assert!(!j.contains("paymentMethod"));
    }
}
