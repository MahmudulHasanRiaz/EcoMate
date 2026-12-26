//! Orders-family write SQL (wave 2): status transition, customers,
//! coupons, discounts, addresses, checkout-leads. Allowlisted-column
//! patch/insert over JSON bodies; values bound; money exact Decimal
//! from JSON number string form. Tenant predicate everywhere.

use rust_decimal::Decimal;
use serde_json::Value;
use sqlx::PgConnection;
use uuid::Uuid;

use ecomate_core::error::HttpError;

use super::handlers::ApiErr;

/// Column bind kind.
#[derive(Clone, Copy)]
pub enum Col {
    /// text
    Text,
    /// numeric exact
    Money,
    /// bigint
    Int,
    /// boolean
    Bool,
    /// uuid (no current allowlist uses it; kept for parity)
    #[allow(dead_code)]
    Uuid,
    /// jsonb
    Json,
    /// timestamptz
    Ts,
    /// text[] from JSON string array
    TextArr,
}

impl Col {
    fn cast(self) -> &'static str {
        match self {
            Self::Text => "::text",
            Self::Money => "::numeric",
            Self::Int => "::bigint",
            Self::Bool => "::boolean",
            Self::Uuid => "::uuid",
            Self::Json => "::jsonb",
            Self::Ts => "::timestamptz",
            Self::TextArr => "::text[]",
        }
    }
}

/// Timestamp bind value: empty/blank string means "not set" (admin
/// forms submit `startsAt: ""` for untouched datetime inputs; Node
/// maps falsy to null). Binding "" with a ::timestamptz cast errors
/// in Postgres (22007) and surfaced as coupon-create 500.
fn ts_value(v: &Value) -> Option<String> {
    v.as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
}

fn dec(v: &Value) -> Option<Decimal> {
    match v {
        Value::Number(n) => n.to_string().parse().ok(),
        Value::String(s) => s.parse().ok(),
        _ => None,
    }
}

macro_rules! bind_col {
    ($q:expr, $kind:expr, $v:expr) => {{
        let v: &Value = $v;
        match $kind {
            Col::Text => $q.bind(v.as_str().map(str::to_string)),
            Col::Ts => $q.bind(ts_value(v)),
            Col::Money => $q.bind(dec(v)),
            Col::Int => $q.bind(v.as_i64()),
            Col::Bool => $q.bind(v.as_bool()),
            Col::Uuid => $q.bind(v.as_str().and_then(|s| s.parse::<Uuid>().ok())),
            Col::Json => $q.bind(if v.is_null() { None } else { Some(v.clone()) }),
            Col::TextArr => $q.bind(v.as_array().map(|a| {
                a.iter()
                    .filter_map(Value::as_str)
                    .map(str::to_string)
                    .collect::<Vec<_>>()
            })),
        }
    }};
}

/// RETURNING whole-row JSON. `table` arrives quoted (e.g. "\"Coupon\"")
/// and must stay quoted: row_to_json(Coupon) folds to lowercase and
/// Postgres errors column "coupon" does not exist (42703).
fn returning_row_json(table: &str) -> String {
    format!("RETURNING row_to_json({table})")
}

fn db_err(e: sqlx::Error) -> ApiErr {
    if let sqlx::Error::Database(db) = &e {
        match db.code().as_deref() {
            Some("23505") => {
                return ApiErr(HttpError::conflict("A unique value is already in use"));
            }
            // FK violation: e.g. deleting a coupon that already has
            // usage rows. Human conflict, never a bare 500.
            Some("23503") => {
                return ApiErr(HttpError::conflict(
                    "This record is in use and cannot be deleted",
                ));
            }
            _ => {}
        }
    }
    tracing::error!(error = %e, "orders write query failed");
    ApiErr(HttpError::internal())
}

/// Patch allowlisted columns present in body; None when row absent.
pub async fn patch_row(
    conn: &mut PgConnection,
    table: &str,
    tenant_id: Uuid,
    id: Uuid,
    body: &Value,
    cols: &[(&str, &str, Col)],
) -> Result<Option<Value>, ApiErr> {
    let present: Vec<_> = cols
        .iter()
        .filter(|(k, _, _)| body.get(k).is_some())
        .copied()
        .collect();
    if present.is_empty() {
        let sql =
            format!("SELECT row_to_json(t) FROM {table} t WHERE t.tenant_id=$1::uuid AND t.id=$2");
        return sqlx::query_scalar(sqlx::AssertSqlSafe(sql.as_str()))
            .bind(tenant_id)
            .bind(id.to_string())
            .fetch_optional(&mut *conn)
            .await
            .map_err(db_err);
    }
    let sets: Vec<String> = present
        .iter()
        .enumerate()
        .map(|(i, (_, col, kind))| format!("\"{col}\" = ${}{}", i + 3, kind.cast()))
        .collect();
    // Whole-row ref must stay quoted: row_to_json(Coupon) folds to
    // lowercase `coupon` -> column "coupon" does not exist (42703).
    let sql = format!(
        "UPDATE {table} SET {}, \"updatedAt\" = now() WHERE tenant_id=$1::uuid AND id=$2 {}",
        sets.join(", "),
        returning_row_json(table)
    );
    let mut q = sqlx::query_scalar(sqlx::AssertSqlSafe(sql.as_str()))
        .bind(tenant_id)
        .bind(id.to_string());
    for (key, _, kind) in &present {
        q = bind_col!(q, *kind, &body[*key]);
    }
    q.fetch_optional(&mut *conn).await.map_err(db_err)
}

/// Insert allowlisted columns present in body.
pub async fn insert_row(
    conn: &mut PgConnection,
    table: &str,
    tenant_id: Uuid,
    body: &Value,
    cols: &[(&str, &str, Col)],
) -> Result<Value, ApiErr> {
    let present: Vec<_> = cols
        .iter()
        .filter(|(k, _, _)| body.get(k).is_some())
        .copied()
        .collect();
    let mut names = vec!["id".into(), "tenant_id".into()];
    let mut vals = vec!["gen_random_uuid()::text".into(), "$1".into()];
    for (i, (_, col, kind)) in present.iter().enumerate() {
        names.push(format!("\"{col}\""));
        vals.push(format!("${}{}", i + 2, kind.cast()));
    }
    names.push("\"createdAt\"".into());
    names.push("\"updatedAt\"".into());
    vals.push("now()".into());
    vals.push("now()".into());
    let sql = format!(
        "INSERT INTO {table} ({}) VALUES ({}) {}",
        names.join(", "),
        vals.join(", "),
        returning_row_json(table)
    );
    let mut q = sqlx::query_scalar(sqlx::AssertSqlSafe(sql.as_str())).bind(tenant_id);
    for (key, _, kind) in &present {
        q = bind_col!(q, *kind, &body[*key]);
    }
    q.fetch_one(&mut *conn).await.map_err(db_err)
}

/// Delete row; false when absent.
pub async fn delete_row(
    conn: &mut PgConnection,
    table: &str,
    tenant_id: Uuid,
    id: Uuid,
) -> Result<bool, ApiErr> {
    let sql = format!("DELETE FROM {table} WHERE tenant_id=$1::uuid AND id=$2");
    let r = sqlx::query(sqlx::AssertSqlSafe(sql.as_str()))
        .bind(tenant_id)
        .bind(id.to_string())
        .execute(&mut *conn)
        .await
        .map_err(db_err)?;
    Ok(r.rows_affected() > 0)
}

/// List rows newest first.
pub async fn list_rows(
    conn: &mut PgConnection,
    table: &str,
    tenant_id: Uuid,
) -> Result<Vec<Value>, ApiErr> {
    let sql = format!(
        "SELECT row_to_json(t) FROM {table} t WHERE t.tenant_id=$1::uuid ORDER BY t.\"createdAt\" DESC"
    );
    sqlx::query_scalar(sqlx::AssertSqlSafe(sql.as_str()))
        .bind(tenant_id)
        .fetch_all(&mut *conn)
        .await
        .map_err(db_err)
}

/// One row by id.
pub async fn get_row(
    conn: &mut PgConnection,
    table: &str,
    tenant_id: Uuid,
    id: Uuid,
) -> Result<Option<Value>, ApiErr> {
    let sql =
        format!("SELECT row_to_json(t) FROM {table} t WHERE t.tenant_id=$1::uuid AND t.id=$2");
    sqlx::query_scalar(sqlx::AssertSqlSafe(sql.as_str()))
        .bind(tenant_id)
        .bind(id.to_string())
        .fetch_optional(&mut *conn)
        .await
        .map_err(db_err)
}

/// Order status (id + name) + payment status snapshot. There is
/// no Order.status column — the name lives on OrderStatus via
/// statusId; selecting `status` 500ed every status transition.
/// FOR UPDATE locks the order row only.
pub async fn order_status(
    conn: &mut PgConnection,
    tenant_id: Uuid,
    id: Uuid,
) -> Result<Option<(String, String, Option<String>)>, ApiErr> {
    sqlx::query_as(
        "SELECT o.\"statusId\", COALESCE(s.name, ''), \
                o.\"paymentStatus\"::text \
         FROM \"Order\" o \
         LEFT JOIN \"OrderStatus\" s \
           ON s.tenant_id = o.tenant_id AND s.id = o.\"statusId\" \
         WHERE o.tenant_id=$1::uuid AND o.id=$2 FOR UPDATE OF o",
    )
    .bind(tenant_id)
    .bind(id.to_string())
    .fetch_optional(&mut *conn)
    .await
    .map_err(db_err)
}

/// Resolve a target status by id (admin sends statusId) or by
/// exact name (legacy {status} callers). None = unknown status.
pub async fn resolve_order_status(
    conn: &mut PgConnection,
    tenant_id: Uuid,
    status_id: Option<&str>,
    status_name: Option<&str>,
) -> Result<Option<(String, String)>, ApiErr> {
    sqlx::query_as(
        "SELECT id, name FROM \"OrderStatus\" \
         WHERE tenant_id=$1::uuid \
           AND (($2::text IS NOT NULL AND id=$2) \
                OR ($2::text IS NULL AND name=$3)) LIMIT 1",
    )
    .bind(tenant_id)
    .bind(status_id)
    .bind(status_name)
    .fetch_optional(&mut *conn)
    .await
    .map_err(db_err)
}

/// Apply status change: statusId column + timeline entry (the
/// OrderStatusHistory table has no DDL evidence; timeline jsonb
/// is what create writes and the admin renders).
pub async fn apply_order_status(
    conn: &mut PgConnection,
    tenant_id: Uuid,
    id: Uuid,
    to_status_id: &str,
    to_status_name: &str,
    note: Option<&str>,
) -> Result<Value, ApiErr> {
    let entry = serde_json::json!([{
        "status": to_status_name,
        "note": note.unwrap_or(""),
        "timestamp": chrono_now_iso(),
    }]);
    sqlx::query_scalar(
        "UPDATE \"Order\" SET \"statusId\"=$3, \"updatedAt\"=now(), \
                timeline = COALESCE(timeline, '[]'::jsonb) || $4::jsonb \
         WHERE tenant_id=$1::uuid AND id=$2 RETURNING row_to_json(\"Order\")",
    )
    .bind(tenant_id)
    .bind(id.to_string())
    .bind(to_status_id)
    .bind(entry.to_string())
    .fetch_one(&mut *conn)
    .await
    .map_err(db_err)
}

fn chrono_now_iso() -> String {
    time::OffsetDateTime::now_utc()
        .format(&time::format_description::well_known::Rfc3339)
        .unwrap_or_default()
}

/// Release managed reservations for order items (cancel/return legs):
/// reservedStock -= qty on variant or product, floored at 0.
pub async fn release_reservations(
    conn: &mut PgConnection,
    tenant_id: Uuid,
    order_id: Uuid,
) -> Result<(), ApiErr> {
    sqlx::query(
        "UPDATE \"ProductVariant\" v SET \"reservedStock\" = \
           GREATEST(COALESCE(v.\"reservedStock\",0) - oi.quantity, 0) \
         FROM \"OrderItem\" oi \
         WHERE oi.tenant_id=$1::uuid AND oi.\"orderId\"=$2 AND oi.\"variantId\" = v.id \
           AND v.tenant_id=$1::uuid",
    )
    .bind(tenant_id)
    .bind(order_id.to_string())
    .execute(&mut *conn)
    .await
    .map_err(db_err)?;
    sqlx::query(
        "UPDATE \"Product\" p SET \"reservedStock\" = \
           GREATEST(COALESCE(p.\"reservedStock\",0) - oi.quantity, 0) \
         FROM \"OrderItem\" oi \
         WHERE oi.tenant_id=$1::uuid AND oi.\"orderId\"=$2 AND oi.\"variantId\" IS NULL \
           AND oi.\"productId\" = p.id AND p.tenant_id=$1::uuid",
    )
    .bind(tenant_id)
    .bind(order_id.to_string())
    .execute(&mut *conn)
    .await
    .map_err(db_err)?;
    Ok(())
}

/// Deduct managed stock on delivery: stock -= qty, reserved -= qty.
pub async fn deduct_stock(
    conn: &mut PgConnection,
    tenant_id: Uuid,
    order_id: Uuid,
) -> Result<(), ApiErr> {
    sqlx::query(
        "UPDATE \"ProductVariant\" v SET stock = GREATEST(COALESCE(v.stock,0) - oi.quantity, 0), \
           \"reservedStock\" = GREATEST(COALESCE(v.\"reservedStock\",0) - oi.quantity, 0) \
         FROM \"OrderItem\" oi \
         WHERE oi.tenant_id=$1::uuid AND oi.\"orderId\"=$2 AND oi.\"variantId\" = v.id \
           AND v.tenant_id=$1::uuid",
    )
    .bind(tenant_id)
    .bind(order_id.to_string())
    .execute(&mut *conn)
    .await
    .map_err(db_err)?;
    sqlx::query(
        "UPDATE \"Product\" p SET stock = GREATEST(COALESCE(p.stock,0) - oi.quantity, 0), \
           \"reservedStock\" = GREATEST(COALESCE(p.\"reservedStock\",0) - oi.quantity, 0) \
         FROM \"OrderItem\" oi \
         WHERE oi.tenant_id=$1::uuid AND oi.\"orderId\"=$2 AND oi.\"variantId\" IS NULL \
           AND oi.\"productId\" = p.id AND p.tenant_id=$1::uuid",
    )
    .bind(tenant_id)
    .bind(order_id.to_string())
    .execute(&mut *conn)
    .await
    .map_err(db_err)?;
    Ok(())
}

/// Customer profile row.
pub async fn customer_row(
    conn: &mut PgConnection,
    tenant_id: Uuid,
    id: Uuid,
) -> Result<Option<Value>, ApiErr> {
    get_row(conn, "\"CustomerProfile\"", tenant_id, id).await
}

/// Customer addresses split shipping/billing (Node getAddresses).
pub async fn customer_addresses(
    conn: &mut PgConnection,
    tenant_id: Uuid,
    customer_id: Uuid,
) -> Result<Vec<Value>, ApiErr> {
    sqlx::query_scalar(
        "SELECT row_to_json(a) FROM \"Address\" a \
         WHERE a.tenant_id=$1::uuid AND a.\"customerId\"=$2 ORDER BY a.\"createdAt\" DESC",
    )
    .bind(tenant_id)
    .bind(customer_id.to_string())
    .fetch_all(&mut *conn)
    .await
    .map_err(db_err)
}

/// Block/unblock: suspension truth is User.status (the order-create
/// suspended checks read it); CustomerProfile has no status column,
/// so updating it 500ed. Profile-only customers (no User row)
/// report found=false only when neither row exists.
pub async fn set_customer_status(
    conn: &mut PgConnection,
    tenant_id: Uuid,
    id: Uuid,
    status: &str,
) -> Result<bool, ApiErr> {
    let r = sqlx::query(
        "UPDATE \"User\" SET status=$3::\"UserStatus\", \"updatedAt\"=now() \
         WHERE tenant_id=$1::uuid AND id=$2",
    )
    .bind(tenant_id)
    .bind(id.to_string())
    .bind(status)
    .execute(&mut *conn)
    .await
    .map_err(db_err)?;
    if r.rows_affected() > 0 {
        return Ok(true);
    }
    let profile: Option<String> =
        sqlx::query_scalar("SELECT id FROM \"CustomerProfile\" WHERE tenant_id=$1::uuid AND id=$2")
            .bind(tenant_id)
            .bind(id.to_string())
            .fetch_optional(&mut *conn)
            .await
            .map_err(db_err)?;
    Ok(profile.is_some())
}

/// Order summary by phone variants: counts + recent orders.
pub async fn order_summary(
    conn: &mut PgConnection,
    tenant_id: Uuid,
    variants: &[String],
) -> Result<Option<Value>, ApiErr> {
    let customer: Option<Value> = sqlx::query_scalar(
        "SELECT row_to_json(cp) FROM \"CustomerProfile\" cp \
         WHERE cp.tenant_id=$1::uuid AND cp.phone = ANY($2) LIMIT 1",
    )
    .bind(tenant_id)
    .bind(variants)
    .fetch_optional(&mut *conn)
    .await
    .map_err(db_err)?;
    let Some(customer) = customer else {
        return Ok(None);
    };
    let cid = customer["id"].as_str().unwrap_or_default().to_string();
    let (total, delivered, cancelled): (i64, i64, i64) = sqlx::query_as(
        "SELECT count(*), count(*) FILTER (WHERE status='Delivered'), \
                count(*) FILTER (WHERE status IN \
                  ('Cancelled','Returned','Return Pending','Damaged','Partial')) \
         FROM \"Order\" WHERE tenant_id=$1::uuid AND \"customerId\"::text=$2",
    )
    .bind(tenant_id)
    .bind(&cid)
    .fetch_one(&mut *conn)
    .await
    .map_err(db_err)?;
    let recent: Vec<Value> = sqlx::query_scalar(
        "SELECT row_to_json(o) FROM \"Order\" o \
         WHERE o.tenant_id=$1::uuid AND o.\"customerId\"::text=$2 \
         ORDER BY o.\"createdAt\" DESC LIMIT 5",
    )
    .bind(tenant_id)
    .bind(&cid)
    .fetch_all(&mut *conn)
    .await
    .map_err(db_err)?;
    let success = if total > 0 {
        (delivered * 100 + total / 2) / total
    } else {
        0
    };
    Ok(Some(serde_json::json!({
        "customer": customer,
        "summary": {
            "totalOrders": total, "deliveredOrders": delivered,
            "cancelledOrders": cancelled, "successRate": success,
        },
        "recentOrders": recent,
    })))
}

/// Coupon usage page + total.
pub async fn coupon_usage(
    conn: &mut PgConnection,
    tenant_id: Uuid,
    coupon_id: Uuid,
    limit: i64,
    offset: i64,
) -> Result<(Vec<Value>, i64), ApiErr> {
    let rows: Vec<(Value, i64)> = sqlx::query_as(
        "SELECT row_to_json(u), count(*) OVER () FROM \"CouponUsage\" u \
         WHERE u.tenant_id=$1::uuid AND u.\"couponId\"=$2 \
         ORDER BY u.\"createdAt\" DESC LIMIT $3 OFFSET $4",
    )
    .bind(tenant_id)
    .bind(coupon_id.to_string())
    .bind(limit)
    .bind(offset)
    .fetch_all(&mut *conn)
    .await
    .map_err(db_err)?;
    let total = rows.first().map(|r| r.1).unwrap_or(0);
    Ok((rows.into_iter().map(|r| r.0).collect(), total))
}

/// Active discount rules (schedule-active, Node findActiveRules).
pub async fn active_discounts(
    conn: &mut PgConnection,
    tenant_id: Uuid,
) -> Result<Vec<Value>, ApiErr> {
    sqlx::query_scalar(
        "SELECT row_to_json(d) FROM \"Discount\" d \
         WHERE d.tenant_id=$1::uuid AND d.\"isActive\" = true \
           AND (d.\"startsAt\" IS NULL OR d.\"startsAt\" <= now()) \
           AND (d.\"endsAt\" IS NULL OR d.\"endsAt\" >= now()) \
         ORDER BY d.\"createdAt\" ASC",
    )
    .bind(tenant_id)
    .fetch_all(&mut *conn)
    .await
    .map_err(db_err)
}

/// Discount applications for one discount.
pub async fn discount_applications(
    conn: &mut PgConnection,
    tenant_id: Uuid,
    discount_id: Uuid,
) -> Result<Vec<Value>, ApiErr> {
    sqlx::query_scalar(
        "SELECT row_to_json(a) FROM \"DiscountApplication\" a \
         WHERE a.tenant_id=$1::uuid AND a.\"discountId\"=$2 ORDER BY a.\"createdAt\" DESC",
    )
    .bind(tenant_id)
    .bind(discount_id.to_string())
    .fetch_all(&mut *conn)
    .await
    .map_err(db_err)
}

/// Addresses owned by user (OwnScoped: userId predicate).
pub async fn user_addresses(
    conn: &mut PgConnection,
    tenant_id: Uuid,
    user_id: &str,
) -> Result<Vec<Value>, ApiErr> {
    sqlx::query_scalar(
        "SELECT row_to_json(a) FROM \"Address\" a \
         WHERE a.tenant_id=$1::uuid AND a.\"userId\"::text=$2 \
         ORDER BY a.\"isDefault\" DESC, a.\"createdAt\" DESC",
    )
    .bind(tenant_id)
    .bind(user_id)
    .fetch_all(&mut *conn)
    .await
    .map_err(db_err)
}

/// Set default address: clear others, set one. False when absent.
pub async fn set_default_address(
    conn: &mut PgConnection,
    tenant_id: Uuid,
    user_id: &str,
    id: Uuid,
) -> Result<Option<Value>, ApiErr> {
    let exists: bool = sqlx::query_scalar(
        "SELECT EXISTS(SELECT 1 FROM \"Address\" \
         WHERE tenant_id=$1::uuid AND id=$2 AND \"userId\"::text=$3)",
    )
    .bind(tenant_id)
    .bind(id.to_string())
    .bind(user_id)
    .fetch_one(&mut *conn)
    .await
    .map_err(db_err)?;
    if !exists {
        return Ok(None);
    }
    sqlx::query(
        "UPDATE \"Address\" SET \"isDefault\"=false \
         WHERE tenant_id=$1::uuid AND \"userId\"::text=$2",
    )
    .bind(tenant_id)
    .bind(user_id)
    .execute(&mut *conn)
    .await
    .map_err(db_err)?;
    let row: Value = sqlx::query_scalar(
        "UPDATE \"Address\" SET \"isDefault\"=true, \"updatedAt\"=now() \
         WHERE tenant_id=$1::uuid AND id=$2 RETURNING row_to_json(\"Address\")",
    )
    .bind(tenant_id)
    .bind(id.to_string())
    .fetch_one(&mut *conn)
    .await
    .map_err(db_err)?;
    Ok(Some(row))
}

/// Checkout-lead summary counts by status.
pub async fn lead_summary(conn: &mut PgConnection, tenant_id: Uuid) -> Result<Value, ApiErr> {
    let rows: Vec<(String, i64)> = sqlx::query_as(
        "SELECT status::text, count(*)::bigint FROM \"CheckoutLead\" \
         WHERE tenant_id=$1::uuid GROUP BY status",
    )
    .bind(tenant_id)
    .fetch_all(&mut *conn)
    .await
    .map_err(db_err)?;
    let mut map = serde_json::Map::new();
    let mut total = 0i64;
    for (status, count) in rows {
        total += count;
        map.insert(status, Value::from(count));
    }
    Ok(serde_json::json!({ "total": total, "byStatus": Value::Object(map) }))
}

/// Bulk patch leads by ids; returns updated count.
pub async fn bulk_patch_leads(
    conn: &mut PgConnection,
    tenant_id: Uuid,
    ids: &[Uuid],
    body: &Value,
    cols: &[(&str, &str, Col)],
) -> Result<i64, ApiErr> {
    let mut count = 0;
    for id in ids {
        if patch_row(conn, "\"CheckoutLead\"", tenant_id, *id, body, cols)
            .await?
            .is_some()
        {
            count += 1;
        }
    }
    Ok(count)
}

#[cfg(test)]
mod tests {
    use super::{returning_row_json, ts_value};
    use serde_json::json;

    #[test]
    fn ts_value_empty_string_is_null() {
        // Admin coupon form submits startsAt/expiresAt as "" when the
        // datetime inputs are untouched; must bind NULL, not "".
        assert_eq!(ts_value(&json!("")), None);
        assert_eq!(ts_value(&json!("   ")), None);
        assert_eq!(ts_value(&json!(null)), None);
    }

    #[test]
    fn returning_row_json_keeps_table_quoted() {
        // Regression: unquoted row_to_json(Coupon) -> column "coupon"
        // does not exist on every coupon create/patch.
        assert_eq!(
            returning_row_json("\"Coupon\""),
            "RETURNING row_to_json(\"Coupon\")"
        );
    }

    #[test]
    fn ts_value_keeps_real_timestamp() {
        assert_eq!(
            ts_value(&json!("2026-12-26T10:00")),
            Some("2026-12-26T10:00".to_string())
        );
    }
}
