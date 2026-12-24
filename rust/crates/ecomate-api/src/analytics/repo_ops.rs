//! Dashboard pending lists + operational/pipeline KPI + activity SQL.
//! Split from repo.rs (hard rule: no god files). Same porting rules:
//! tenant_id predicate everywhere, bound-side UTC conversion,
//! money ::text exact. Node: dashboard-drizzle.repository.ts.

use rust_decimal::Decimal;
use serde_json::{Value, json};
use sqlx::{AssertSqlSafe, PgConnection, Row};
use uuid::Uuid;

use super::dto::ApiError;
use super::repo::ts;

/// Column kinds for full-row pending lists (Node REFUND/PAYMENT specs).
#[derive(Clone, Copy)]
enum Col {
    Text,
    Dec,
    Date,
    Uuid,
}

fn row_json(r: &sqlx::postgres::PgRow, spec: &[(&str, Col)], display_id: Option<String>) -> Value {
    let mut obj = serde_json::Map::new();
    for (name, kind) in spec {
        let v = match kind {
            Col::Text => r
                .try_get::<Option<String>, _>(*name)
                .ok()
                .flatten()
                .map_or(Value::Null, Value::String),
            Col::Uuid => r
                .try_get::<Option<Uuid>, _>(*name)
                .ok()
                .flatten()
                .map_or(Value::Null, |u| json!(u.to_string())),
            // Prisma Decimal JSON-serializes as string.
            Col::Dec => r
                .try_get::<Option<String>, _>(*name)
                .ok()
                .flatten()
                .map_or(Value::Null, Value::String),
            Col::Date => super::repo::iso_col(r, name),
        };
        obj.insert((*name).to_string(), v);
    }
    obj.insert("order".to_string(), json!({ "displayId": display_id }));
    Value::Object(obj)
}

const REFUND_COLS: &[(&str, Col)] = &[
    ("tenantId", Col::Uuid),
    ("id", Col::Uuid),
    ("orderId", Col::Uuid),
    ("amount", Col::Dec),
    ("reason", Col::Text),
    ("status", Col::Text),
    ("processedBy", Col::Text),
    ("processedAt", Col::Date),
    ("notes", Col::Text),
    ("method", Col::Text),
    ("exchangeOrderId", Col::Uuid),
    ("sourcePaymentId", Col::Uuid),
    ("createdAt", Col::Date),
    ("updatedAt", Col::Date),
];

const PAYMENT_COLS: &[(&str, Col)] = &[
    ("tenantId", Col::Uuid),
    ("id", Col::Uuid),
    ("orderId", Col::Uuid),
    ("gatewayCode", Col::Text),
    ("accountId", Col::Uuid),
    ("amount", Col::Dec),
    ("transactionId", Col::Text),
    ("providerPaymentId", Col::Text),
    ("screenshot", Col::Text),
    ("account", Col::Text),
    ("recordedBy", Col::Text),
    ("submittedBy", Col::Text),
    ("recordedAt", Col::Date),
    ("status", Col::Text),
    ("verifiedBy", Col::Text),
    ("verifiedAt", Col::Date),
    ("verificationSource", Col::Text),
    ("notes", Col::Text),
    ("feeAmount", Col::Dec),
    ("sourceOrderId", Col::Uuid),
    ("appliedCreditAmount", Col::Dec),
    ("sourcePaymentId", Col::Uuid),
    ("journalEntryId", Col::Uuid),
    ("reversalJournalEntryId", Col::Uuid),
    ("createdAt", Col::Date),
];

fn select_cols(alias: &str, spec: &[(&str, Col)]) -> String {
    spec.iter()
        .map(|(name, kind)| {
            if *name == "tenantId" {
                return format!("{alias}.tenant_id AS \"tenantId\"");
            }
            match kind {
                Col::Dec => format!("{alias}.\"{name}\"::text AS \"{name}\""),
                Col::Date => format!("({alias}.\"{name}\" AT TIME ZONE 'UTC') AS \"{name}\""),
                Col::Text if *name == "status" && alias == "pay" => {
                    format!("{alias}.status::text AS \"status\"")
                }
                _ => format!("{alias}.\"{name}\""),
            }
        })
        .collect::<Vec<_>>()
        .join(", ")
}

/// Pending refunds (latest 10) with order displayId, Node shape.
pub async fn pending_refunds(
    conn: &mut PgConnection,
    tenant_id: Uuid,
) -> Result<Vec<Value>, ApiError> {
    let rows = sqlx::query(AssertSqlSafe(format!(
        "SELECT {}, o.\"displayId\" AS \"ord__displayId\" \
         FROM \"Refund\" r JOIN \"Order\" o \
         ON o.id = r.\"orderId\" AND o.tenant_id = $1::uuid \
         WHERE r.tenant_id = $1::uuid AND r.status = 'pending' \
         ORDER BY r.\"createdAt\" DESC, r.id DESC LIMIT 10",
        select_cols("r", REFUND_COLS)
    )))
    .bind(tenant_id)
    .fetch_all(&mut *conn)
    .await?;
    Ok(rows
        .iter()
        .map(|r| {
            row_json(
                r,
                REFUND_COLS,
                r.try_get::<Option<String>, _>("ord__displayId")
                    .ok()
                    .flatten(),
            )
        })
        .collect())
}

/// Pending payments (latest 10) with order displayId, Node shape.
/// Capability secrets (viewToken/idempotencyKey) are never selected.
pub async fn pending_payments(
    conn: &mut PgConnection,
    tenant_id: Uuid,
) -> Result<Vec<Value>, ApiError> {
    let rows = sqlx::query(AssertSqlSafe(format!(
        "SELECT {}, o.\"displayId\" AS \"ord__displayId\" \
         FROM \"Payment\" pay JOIN \"Order\" o \
         ON o.id = pay.\"orderId\" AND o.tenant_id = $1::uuid \
         WHERE pay.tenant_id = $1::uuid AND pay.status::text = 'PENDING' \
         ORDER BY pay.\"createdAt\" DESC, pay.id DESC LIMIT 10",
        select_cols("pay", PAYMENT_COLS)
    )))
    .bind(tenant_id)
    .fetch_all(&mut *conn)
    .await?;
    Ok(rows
        .iter()
        .map(|r| {
            row_json(
                r,
                PAYMENT_COLS,
                r.try_get::<Option<String>, _>("ord__displayId")
                    .ok()
                    .flatten(),
            )
        })
        .collect())
}

/// Shared operational/pipeline KPI pieces.
pub struct KpiPieces {
    /// Orders created in period.
    pub new_orders: i64,
    /// Current pending payments count.
    pub pending_payments: i64,
    /// Current pending refunds count.
    pub pending_refunds: i64,
    /// PAID revenue in period.
    pub revenue: Decimal,
}

async fn kpi_pieces(
    conn: &mut PgConnection,
    tenant_id: Uuid,
    start: i64,
    end: i64,
) -> Result<KpiPieces, ApiError> {
    let (s, e) = (ts(start), ts(end));
    let new_orders = sqlx::query(AssertSqlSafe(format!(
        "SELECT COUNT(*)::text AS count FROM \"Order\" o \
         WHERE o.tenant_id = $1::uuid AND o.\"trashedAt\" IS NULL \
         AND o.kind::text = 'SALE' {}",
        super::repo::range("o", "createdAt", 2)
    )))
    .bind(tenant_id)
    .bind(s)
    .bind(e)
    .fetch_one(&mut *conn)
    .await?;
    let pp = sqlx::query(
        "SELECT COUNT(*)::text AS count FROM \"Payment\" pay \
         WHERE pay.tenant_id = $1::uuid AND pay.status::text = 'PENDING'",
    )
    .bind(tenant_id)
    .fetch_one(&mut *conn)
    .await?;
    let pr = sqlx::query(
        "SELECT COUNT(*)::text AS count FROM \"Refund\" r \
         WHERE r.tenant_id = $1::uuid AND r.status = 'pending'",
    )
    .bind(tenant_id)
    .fetch_one(&mut *conn)
    .await?;
    let revenue = sqlx::query(AssertSqlSafe(format!(
        "SELECT SUM(pay.amount)::text AS amount FROM \"Payment\" pay \
         JOIN \"Order\" o ON o.id = pay.\"orderId\" AND o.tenant_id = $1::uuid \
         WHERE pay.tenant_id = $1::uuid AND pay.status::text = 'PAID' \
         AND o.\"trashedAt\" IS NULL AND o.kind::text = 'SALE' {}",
        super::repo::range("pay", "createdAt", 2)
    )))
    .bind(tenant_id)
    .bind(s)
    .bind(e)
    .fetch_one(&mut *conn)
    .await?;
    Ok(KpiPieces {
        new_orders: super::repo::count(&new_orders, "count"),
        pending_payments: super::repo::count(&pp, "count"),
        pending_refunds: super::repo::count(&pr, "count"),
        revenue: super::repo::dec(&revenue, "amount"),
    })
}

/// Operational (activity) KPI pieces + lifecycle events + statuses.
pub struct OperationalPieces {
    /// Shared pieces.
    pub pieces: KpiPieces,
    /// (canonical status, distinct orders entered).
    pub event_rows: Vec<(Option<String>, i64)>,
    /// (name, color, sortOrder) per configured status.
    pub statuses: Vec<(String, String, i64)>,
}

/// Lifecycle events SQL. Bounds bind as `OffsetDateTime`
/// (TIMESTAMPTZ): the casts MUST be `::timestamptz` — `::timestamp`
/// makes the server describe $2/$3 as timestamp-without-tz and sqlx
/// strong param checking rejects the bind on every call (500).
/// Timeline guard: legacy non-array jsonb would make
/// `jsonb_array_elements` raise ("cannot extract elements").
const LIFECYCLE_SQL: &str = "WITH period AS (\
         SELECT $2::timestamptz AS range_start, \
         $3::timestamptz AS range_end), \
         events AS (\
         SELECT o.id AS order_id, \
         CASE WHEN e->>'status' = 'DELIVERED' THEN 'Delivered' \
         WHEN e->>'status' = 'PICKED_UP' THEN 'Shipping' \
         ELSE e->>'status' END AS status \
         FROM \"Order\" o \
         CROSS JOIN LATERAL jsonb_array_elements(\
         CASE WHEN jsonb_typeof(o.timeline) = 'array' \
         THEN o.timeline ELSE '[]'::jsonb END) e \
         CROSS JOIN period p \
         WHERE o.tenant_id = $1::uuid AND o.\"trashedAt\" IS NULL \
         AND o.kind::text = 'SALE' AND e ? 'timestamp' \
         AND e->>'timestamp' ~ '^\\d{4}-\\d{2}-\\d{2}' \
         AND (e->>'timestamp')::timestamptz BETWEEN p.range_start AND p.range_end \
         UNION ALL \
         SELECT d.\"orderId\", 'Shipping' FROM \"Dispatch\" d \
         JOIN \"Order\" o ON o.id = d.\"orderId\" AND o.tenant_id = $1::uuid \
         AND o.\"trashedAt\" IS NULL CROSS JOIN period p \
         WHERE d.tenant_id = $1::uuid AND o.kind::text = 'SALE' \
         AND (d.\"pickedUpAt\" AT TIME ZONE 'UTC') BETWEEN p.range_start AND p.range_end \
         UNION ALL \
         SELECT d.\"orderId\", 'Delivered' FROM \"Dispatch\" d \
         JOIN \"Order\" o ON o.id = d.\"orderId\" AND o.tenant_id = $1::uuid \
         AND o.\"trashedAt\" IS NULL CROSS JOIN period p \
         WHERE d.tenant_id = $1::uuid AND o.kind::text = 'SALE' \
         AND (d.\"deliveredAt\" AT TIME ZONE 'UTC') BETWEEN p.range_start AND p.range_end) \
         SELECT status, COUNT(DISTINCT order_id)::int AS orders \
         FROM events WHERE status IS NOT NULL GROUP BY status";

/// Node `operationalKpis`: lifecycle raw verbatim + tenant predicates.
/// Courier literals normalize in SQL; COUNT(DISTINCT order_id) dedupes
/// timeline vs dispatch branches (counting principle 2/3).
pub async fn operational_kpis(
    conn: &mut PgConnection,
    tenant_id: Uuid,
    start: i64,
    end: i64,
) -> Result<OperationalPieces, ApiError> {
    let pieces = kpi_pieces(conn, tenant_id, start, end).await?;
    let lifecycle = sqlx::query(LIFECYCLE_SQL)
        .bind(tenant_id)
        .bind(ts(start))
        .bind(ts(end))
        .fetch_all(&mut *conn)
        .await?;
    let statuses = sqlx::query(
        "SELECT s.name, s.color, s.\"sortOrder\" FROM \"OrderStatus\" s \
         WHERE s.tenant_id = $1::uuid ORDER BY s.\"sortOrder\" ASC, s.id ASC",
    )
    .bind(tenant_id)
    .fetch_all(&mut *conn)
    .await?;
    Ok(OperationalPieces {
        pieces,
        event_rows: lifecycle
            .iter()
            .map(|r| {
                (
                    r.try_get::<Option<String>, _>("status").ok().flatten(),
                    i64::from(r.try_get::<i32, _>("orders").unwrap_or(0)),
                )
            })
            .collect(),
        statuses: statuses
            .iter()
            .map(|r| {
                (
                    r.try_get::<String, _>("name").unwrap_or_default(),
                    r.try_get::<Option<String>, _>("color")
                        .ok()
                        .flatten()
                        .unwrap_or_default(),
                    i64::from(r.try_get::<i32, _>("sortOrder").unwrap_or(0)),
                )
            })
            .collect(),
    })
}

/// Pipeline (cohort current-state) KPI pieces.
pub struct PipelinePieces {
    /// Shared pieces.
    pub pieces: KpiPieces,
    /// (id, name, color, sortOrder) per configured status.
    pub statuses: Vec<(String, String, String, i64)>,
    /// (statusId, count) cohort groups.
    pub groups: Vec<(String, i64)>,
}

/// Node `pipelineKpis`.
pub async fn pipeline_kpis(
    conn: &mut PgConnection,
    tenant_id: Uuid,
    start: i64,
    end: i64,
) -> Result<PipelinePieces, ApiError> {
    let pieces = kpi_pieces(conn, tenant_id, start, end).await?;
    let statuses = sqlx::query(
        "SELECT s.id, s.name, s.color, s.\"sortOrder\" FROM \"OrderStatus\" s \
         WHERE s.tenant_id = $1::uuid ORDER BY s.\"sortOrder\" ASC, s.id ASC",
    )
    .bind(tenant_id)
    .fetch_all(&mut *conn)
    .await?;
    let groups = sqlx::query(AssertSqlSafe(format!(
        "SELECT o.\"statusId\", COUNT(*)::int AS \"_count\" FROM \"Order\" o \
         WHERE o.tenant_id = $1::uuid AND o.\"trashedAt\" IS NULL \
         AND o.kind::text = 'SALE' {} GROUP BY o.\"statusId\"",
        super::repo::range("o", "createdAt", 2)
    )))
    .bind(tenant_id)
    .bind(ts(start))
    .bind(ts(end))
    .fetch_all(&mut *conn)
    .await?;
    Ok(PipelinePieces {
        pieces,
        // OrderStatus.id / Order.statusId are TEXT in DDL (gate-a),
        // not uuid: decoding as Uuid failed for every row, collapsing
        // all tiles/groups to "" and corrupting cohort counts.
        statuses: statuses
            .iter()
            .map(|r| {
                (
                    r.try_get::<String, _>("id").unwrap_or_default(),
                    r.try_get::<String, _>("name").unwrap_or_default(),
                    r.try_get::<Option<String>, _>("color")
                        .ok()
                        .flatten()
                        .unwrap_or_default(),
                    i64::from(r.try_get::<i32, _>("sortOrder").unwrap_or(0)),
                )
            })
            .collect(),
        groups: groups
            .iter()
            .map(|r| {
                (
                    r.try_get::<String, _>("statusId").unwrap_or_default(),
                    i64::from(r.try_get::<i32, _>("_count").unwrap_or(0)),
                )
            })
            .collect(),
    })
}

/// Activity log (latest 20 updated orders), Node mapped shape.
pub async fn activity_log(
    conn: &mut PgConnection,
    tenant_id: Uuid,
) -> Result<Vec<Value>, ApiError> {
    let rows = sqlx::query(
        "SELECT o.id, o.\"displayId\", \
         (o.\"updatedAt\" AT TIME ZONE 'UTC') AS \"updatedAt\", \
         s.name AS \"statusName\", c.name AS \"customerName\" \
         FROM \"Order\" o JOIN \"OrderStatus\" s \
         ON s.id = o.\"statusId\" AND s.tenant_id = $1::uuid \
         LEFT JOIN \"CustomerProfile\" c \
         ON c.id = o.\"customerId\" AND c.tenant_id = $1::uuid \
         WHERE o.tenant_id = $1::uuid AND o.\"trashedAt\" IS NULL \
         ORDER BY o.\"updatedAt\" DESC, o.id DESC LIMIT 20",
    )
    .bind(tenant_id)
    .fetch_all(&mut *conn)
    .await?;
    Ok(rows
        .iter()
        .map(|r| {
            json!({
                "id": r.try_get::<Uuid, _>("id").map(|u| u.to_string()).unwrap_or_default(),
                "displayId": r.try_get::<Option<String>, _>("displayId").ok().flatten(),
                "status": r.try_get::<String, _>("statusName").unwrap_or_default(),
                "customerName": r.try_get::<Option<String>, _>("customerName").ok().flatten()
                    .unwrap_or_else(|| "Unknown".to_string()),
                "updatedAt": super::repo::iso_col(r, "updatedAt"),
            })
        })
        .collect())
}

#[cfg(test)]
mod tests {
    use super::LIFECYCLE_SQL;

    /// Regression: bounds bind as OffsetDateTime (TIMESTAMPTZ); a
    /// `::timestamp` cast makes PG describe $2/$3 as
    /// timestamp-without-tz and sqlx strong param checking rejects
    /// every operational/today-kpi call (500 before reaching PG).
    #[test]
    fn lifecycle_bounds_cast_timestamptz_not_timestamp() {
        assert!(LIFECYCLE_SQL.contains("$2::timestamptz"));
        assert!(LIFECYCLE_SQL.contains("$3::timestamptz"));
        assert!(!LIFECYCLE_SQL.contains("$2::timestamp "));
        assert!(!LIFECYCLE_SQL.contains("$3::timestamp "));
    }

    /// Regression: non-array timeline jsonb must not reach
    /// jsonb_array_elements (PG: cannot extract elements).
    #[test]
    fn lifecycle_timeline_array_guarded() {
        assert!(LIFECYCLE_SQL.contains("jsonb_typeof(o.timeline) = 'array'"));
    }
}
