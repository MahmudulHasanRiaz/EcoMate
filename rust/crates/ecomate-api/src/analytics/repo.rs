//! Aggregation SQL for analytics + dashboard reads.
//!
//! Ported 1:1 from Node drizzle repositories (main 69d487c):
//! `analytics/analytics-drizzle.repository.ts`,
//! `dashboard/dashboard-drizzle.repository.ts`.
//! Every query: explicit `tenant_id = $1::uuid` predicate on every table/join
//! plus RLS GUC via `with_tenant` (defense in depth, as Node dual path).
//! Naive TIMESTAMP columns store UTC wall time: bounds convert
//! bound-side `col >= ($n::timestamptz AT TIME ZONE 'UTC')` so indexes
//! stay usable; selected timestamps pin `AT TIME ZONE 'UTC'`.
//! Money sums `::text` -> exact Decimal, never float in SQL layer.

use rust_decimal::Decimal;
use serde_json::{Value, json};
use sqlx::{AssertSqlSafe, PgConnection, Row};
use std::str::FromStr;
use time::OffsetDateTime;
use uuid::Uuid;

use super::dto::ApiError;

/// Epoch ms -> bindable timestamptz.
pub fn ts(ms: i64) -> OffsetDateTime {
    OffsetDateTime::from_unix_timestamp_nanos(i128::from(ms) * 1_000_000)
        .unwrap_or(OffsetDateTime::UNIX_EPOCH)
}

/// Optional epoch ms -> optional timestamptz bind (NULL = unbounded).
pub fn ts_opt(ms: Option<i64>) -> Option<OffsetDateTime> {
    ms.map(ts)
}

pub(super) fn dec(row: &sqlx::postgres::PgRow, col: &str) -> Decimal {
    row.try_get::<Option<String>, _>(col)
        .ok()
        .flatten()
        .and_then(|s| Decimal::from_str(&s).ok())
        .unwrap_or_default()
}

pub(super) fn count(row: &sqlx::postgres::PgRow, col: &str) -> i64 {
    row.try_get::<Option<String>, _>(col)
        .ok()
        .flatten()
        .and_then(|s| s.parse().ok())
        .unwrap_or(0)
}

/// Bound-side UTC range fragment; $lo = gte, $lo+1 = lte (nullable).
pub(super) fn range(alias: &str, column: &str, lo: usize) -> String {
    format!(
        "AND (${lo}::timestamptz IS NULL OR {alias}.\"{column}\" >= (${lo}::timestamptz AT TIME ZONE 'UTC')) \
         AND (${}::timestamptz IS NULL OR {alias}.\"{column}\" <= (${}::timestamptz AT TIME ZONE 'UTC'))",
        lo + 1,
        lo + 1
    )
}

/// Phase 7 per-EcoMate-Website predicate. Included ONLY when a
/// website filter is present (flag on + ?websiteId=), so dark
/// SQL is byte-identical and never names `website_id`
/// (pre-DDL safe). Bind index = the website uuid parameter.
pub(super) fn website_pred(alias: &str, bind: usize, website: Option<Uuid>) -> String {
    match website {
        Some(_) => format!(" AND {alias}.website_id = ${bind}::uuid"),
        None => String::new(),
    }
}

/// Phase 7 gap: PageView predicate (unaliased table in the
/// marketing queries). Dark = empty, never names website_id.
pub(super) fn pageview_website_pred(website: Option<Uuid>) -> &'static str {
    match website {
        Some(_) => " AND website_id = $4::uuid",
        None => "",
    }
}

/// One row of the by-website sales report. `website_id: None`
/// = unattributed (POS/manual/pre-tag orders) — included so
/// total = sum of all rows, never silently dropped.
pub struct WebsiteSalesRow {
    pub website_id: Option<Uuid>,
    pub website_name: Option<String>,
    pub orders: i64,
    pub revenue: Decimal,
}

/// Report total = sum over every row incl. unattributed.
#[must_use]
pub fn website_sales_total(rows: &[WebsiteSalesRow]) -> (i64, Decimal) {
    rows.iter().fold((0, Decimal::ZERO), |(o, r), row| {
        (o + row.orders, r + row.revenue)
    })
}

/// Sales KPI aggregates: orders count, PAID revenue, completed refunds.
pub struct SalesAggregates {
    /// SALE orders in range.
    pub total_orders: i64,
    /// Booked Σ Order.total on SALE orders in range.
    pub total_revenue: Decimal,
    /// Completed refund sum.
    pub total_refunds: Decimal,
}

/// Node `salesAggregates` (3 aggregates, one snapshot).
pub async fn sales_aggregates(
    conn: &mut PgConnection,
    tenant_id: Uuid,
    start: Option<i64>,
    end: Option<i64>,
    website: Option<Uuid>,
) -> Result<SalesAggregates, ApiError> {
    let (s, e) = (ts_opt(start), ts_opt(end));
    let pred = website_pred("o", 4, website);
    let mut order_q = sqlx::query(AssertSqlSafe(format!(
        "SELECT COUNT(*)::text AS count FROM \"Order\" o \
         WHERE o.tenant_id = $1::uuid AND o.\"trashedAt\" IS NULL \
         AND o.kind::text = 'SALE' {}{pred}",
        range("o", "createdAt", 2)
    )))
    .bind(tenant_id)
    .bind(s)
    .bind(e);
    if let Some(w) = website {
        order_q = order_q.bind(w);
    }
    let order = order_q.fetch_one(&mut *conn).await?;
    // Revenue truth (cycle-14): ONE definition everywhere —
    // booked = Σ Order.total, SALE, non-trashed, Order.createdAt
    // in range. Identical to business-analytics Overview/Sales
    // booked; PAID-payment sums made Dashboard read ৳0 beside
    // Analytics ৳4,181 for the same period (COD unpaid yet).
    let mut payment_q = sqlx::query(AssertSqlSafe(format!(
        "SELECT SUM(o.total)::text AS amount FROM \"Order\" o \
         WHERE o.tenant_id = $1::uuid AND o.\"trashedAt\" IS NULL \
         AND o.kind::text = 'SALE' {}{pred}",
        range("o", "createdAt", 2)
    )))
    .bind(tenant_id)
    .bind(s)
    .bind(e);
    if let Some(w) = website {
        payment_q = payment_q.bind(w);
    }
    let payment = payment_q.fetch_one(&mut *conn).await?;
    // Refunds follow their order's website (join only when
    // filtering; dark query unchanged).
    let refund_pred = if website.is_some() {
        " AND EXISTS (SELECT 1 FROM \"Order\" o \
           WHERE o.tenant_id = $1::uuid AND o.id = r.\"orderId\" \
             AND o.website_id = $4::uuid)"
    } else {
        ""
    };
    let mut refund_q = sqlx::query(AssertSqlSafe(format!(
        "SELECT SUM(r.amount)::text AS amount FROM \"Refund\" r \
         WHERE r.tenant_id = $1::uuid AND r.status = 'completed' {}{refund_pred}",
        range("r", "createdAt", 2)
    )))
    .bind(tenant_id)
    .bind(s)
    .bind(e);
    if let Some(w) = website {
        refund_q = refund_q.bind(w);
    }
    let refund = refund_q.fetch_one(&mut *conn).await?;
    Ok(SalesAggregates {
        total_orders: count(&order, "count"),
        total_revenue: dec(&payment, "amount"),
        total_refunds: dec(&refund, "amount"),
    })
}

/// Phase 7 by-website sales report (computed from orders; at
/// 5k orders/day/tenant a GROUP BY on the Phase 1
/// (tenant, website, createdAt) index needs no rollup table).
/// Name = latest snapshot, so deleted websites still label.
pub async fn sales_by_website(
    conn: &mut PgConnection,
    tenant_id: Uuid,
    start: Option<i64>,
    end: Option<i64>,
) -> Result<Vec<WebsiteSalesRow>, ApiError> {
    let rows = sqlx::query(AssertSqlSafe(format!(
        "SELECT o.website_id, \
           (array_agg(o.website_name_snapshot \
              ORDER BY o.\"createdAt\" DESC) \
              FILTER (WHERE o.website_name_snapshot IS NOT NULL))[1] \
             AS website_name, \
           COUNT(*)::text AS orders, SUM(o.total)::text AS revenue \
         FROM \"Order\" o \
         WHERE o.tenant_id = $1::uuid AND o.\"trashedAt\" IS NULL \
           AND o.kind::text = 'SALE' {} \
         GROUP BY o.website_id \
         ORDER BY revenue DESC NULLS LAST, o.website_id NULLS LAST",
        range("o", "createdAt", 2)
    )))
    .bind(tenant_id)
    .bind(ts_opt(start))
    .bind(ts_opt(end))
    .fetch_all(&mut *conn)
    .await?;
    Ok(rows
        .iter()
        .map(|r| WebsiteSalesRow {
            website_id: r.try_get::<Option<Uuid>, _>("website_id").ok().flatten(),
            website_name: r
                .try_get::<Option<String>, _>("website_name")
                .ok()
                .flatten(),
            orders: count(r, "orders"),
            revenue: dec(r, "revenue"),
        })
        .collect())
}

/// Revenue trend rows: (Dhaka date, exact revenue). Sparse, as Node.
pub async fn revenue_trend(
    conn: &mut PgConnection,
    tenant_id: Uuid,
    start: Option<i64>,
    end: Option<i64>,
    website: Option<Uuid>,
) -> Result<Vec<(String, Decimal)>, ApiError> {
    // Phase 7: paid revenue follows the order's website.
    let pred = website_pred("o", 4, website);
    let mut q = sqlx::query(AssertSqlSafe(format!(
        "SELECT ((p.\"createdAt\" AT TIME ZONE 'UTC') AT TIME ZONE 'Asia/Dhaka')::date::text AS date, \
         SUM(p.amount)::text AS revenue \
         FROM \"Payment\" p JOIN \"Order\" o \
         ON o.id = p.\"orderId\" AND o.tenant_id = $1::uuid \
         WHERE p.tenant_id = $1::uuid AND p.status::text = 'PAID' \
         AND o.kind::text = 'SALE' \
         AND ($2::timestamptz IS NULL OR (p.\"createdAt\" AT TIME ZONE 'UTC') >= $2) \
         AND ($3::timestamptz IS NULL OR (p.\"createdAt\" AT TIME ZONE 'UTC') <= $3){pred} \
         GROUP BY ((p.\"createdAt\" AT TIME ZONE 'UTC') AT TIME ZONE 'Asia/Dhaka')::date \
         ORDER BY date ASC",
    )))
    .bind(tenant_id)
    .bind(ts_opt(start))
    .bind(ts_opt(end));
    if let Some(w) = website {
        q = q.bind(w);
    }
    let rows = q.fetch_all(&mut *conn).await?;
    Ok(rows
        .iter()
        .map(|r| {
            (
                r.try_get::<String, _>("date").unwrap_or_default(),
                dec(r, "revenue"),
            )
        })
        .collect())
}

/// Marketing KPI session aggregates.
pub struct MarketingAggregates {
    /// Total page views (NULL-session group included).
    pub page_views: i64,
    /// Distinct non-null sessions.
    pub unique_visitors: i64,
    /// Sessions (= unique visitors in Node semantics).
    pub sessions: i64,
    /// Single-view sessions.
    pub bounce_sessions: i64,
}

/// Node `marketingKpi` one-query form.
pub async fn marketing_kpi(
    conn: &mut PgConnection,
    tenant_id: Uuid,
    start: Option<i64>,
    end: Option<i64>,
    website: Option<Uuid>,
) -> Result<MarketingAggregates, ApiError> {
    // Phase 7 gap: PageView.website_id predicate only when
    // filtering (flag on + ?websiteId=); dark SQL unchanged.
    // Unstamped historical rows are unattributed: counted in
    // the unfiltered total, excluded from a website filter.
    let pred = pageview_website_pred(website);
    let mut q = sqlx::query(AssertSqlSafe(format!(
        "SELECT COALESCE(SUM(cnt), 0)::text AS \"pageViews\", \
         COUNT(*) FILTER (WHERE \"sessionId\" IS NOT NULL)::text AS \"uniqueVisitors\", \
         COUNT(*) FILTER (WHERE \"sessionId\" IS NOT NULL)::text AS sessions, \
         COUNT(*) FILTER (WHERE \"sessionId\" IS NOT NULL AND cnt = 1)::text AS \"bounceSessions\" \
         FROM (SELECT \"sessionId\", COUNT(*) AS cnt FROM \"PageView\" \
         WHERE tenant_id = $1::uuid \
         AND ($2::timestamptz IS NULL OR \"timestamp\" >= ($2::timestamptz AT TIME ZONE 'UTC')) \
         AND ($3::timestamptz IS NULL OR \"timestamp\" <= ($3::timestamptz AT TIME ZONE 'UTC')){pred} \
         GROUP BY \"sessionId\") per_session",
    )))
    .bind(tenant_id)
    .bind(ts_opt(start))
    .bind(ts_opt(end));
    if let Some(w) = website {
        q = q.bind(w);
    }
    let row = q.fetch_one(&mut *conn).await?;
    Ok(MarketingAggregates {
        page_views: count(&row, "pageViews"),
        unique_visitors: count(&row, "uniqueVisitors"),
        sessions: count(&row, "sessions"),
        bounce_sessions: count(&row, "bounceSessions"),
    })
}

/// Traffic sources: (source, visits), numeric order (Node dual path).
pub async fn traffic_sources(
    conn: &mut PgConnection,
    tenant_id: Uuid,
    start: Option<i64>,
    end: Option<i64>,
    website: Option<Uuid>,
) -> Result<Vec<(String, i64)>, ApiError> {
    let pred = pageview_website_pred(website);
    let mut q = sqlx::query(AssertSqlSafe(format!(
        "SELECT COALESCE(\"source\", 'direct') AS source, COUNT(*)::text AS visits \
         FROM \"PageView\" WHERE tenant_id = $1::uuid \
         AND ($2::timestamptz IS NULL OR (\"timestamp\" AT TIME ZONE 'UTC') >= $2) \
         AND ($3::timestamptz IS NULL OR (\"timestamp\" AT TIME ZONE 'UTC') <= $3){pred} \
         GROUP BY \"source\" ORDER BY COUNT(*) DESC, source ASC",
    )))
    .bind(tenant_id)
    .bind(ts_opt(start))
    .bind(ts_opt(end));
    if let Some(w) = website {
        q = q.bind(w);
    }
    let rows = q.fetch_all(&mut *conn).await?;
    Ok(rows
        .iter()
        .map(|r| {
            (
                r.try_get::<String, _>("source")
                    .unwrap_or_else(|_| "direct".to_string()),
                count(r, "visits"),
            )
        })
        .collect())
}

/// Resolve configured status names to ids once per call.
/// OrderStatus.id is TEXT in DDL (only tenant_id is uuid):
/// decoding as Uuid silently dropped every id, so pending-orders
/// returned [] while the pipeline tile counted the same orders.
pub async fn status_ids_by_names(
    conn: &mut PgConnection,
    tenant_id: Uuid,
    names: &[&str],
) -> Result<Vec<String>, ApiError> {
    let names: Vec<String> = names.iter().map(|s| s.to_string()).collect();
    let rows = sqlx::query(
        "SELECT s.id FROM \"OrderStatus\" s WHERE s.tenant_id = $1::uuid AND s.name = ANY($2)",
    )
    .bind(tenant_id)
    .bind(names)
    .fetch_all(&mut *conn)
    .await?;
    Ok(rows
        .iter()
        .filter_map(|r| r.try_get::<String, _>("id").ok())
        .collect())
}

/// Dashboard stats snapshot pieces.
pub struct StatsPieces {
    /// SALE orders in range.
    pub total_orders: i64,
    /// Booked revenue in range (Σ Order.total; see sales_aggregates).
    pub total_revenue: Decimal,
    /// All customer profiles (range-independent, as Node).
    pub total_customers: i64,
    /// Active products (range-independent, as Node).
    pub total_products: i64,
    /// Recent orders, Node mapped shape.
    pub recent_orders: Vec<Value>,
}

/// Node dashboard `stats` (5 sites, one snapshot).
pub async fn dashboard_stats(
    conn: &mut PgConnection,
    tenant_id: Uuid,
    start: Option<i64>,
    end: Option<i64>,
) -> Result<StatsPieces, ApiError> {
    let (s, e) = (ts_opt(start), ts_opt(end));
    let orders = sqlx::query(AssertSqlSafe(format!(
        "SELECT COUNT(*)::text AS count FROM \"Order\" o \
         WHERE o.tenant_id = $1::uuid AND o.\"trashedAt\" IS NULL \
         AND o.kind::text = 'SALE' {}",
        range("o", "createdAt", 2)
    )))
    .bind(tenant_id)
    .bind(s)
    .bind(e)
    .fetch_one(&mut *conn)
    .await?;
    let revenue = sqlx::query(AssertSqlSafe(format!(
        "SELECT SUM(o.total)::text AS amount FROM \"Order\" o \
         WHERE o.tenant_id = $1::uuid \
         AND o.\"trashedAt\" IS NULL AND o.kind::text = 'SALE' {}",
        range("o", "createdAt", 2)
    )))
    .bind(tenant_id)
    .bind(s)
    .bind(e)
    .fetch_one(&mut *conn)
    .await?;
    let customers = sqlx::query(
        "SELECT COUNT(*)::text AS count FROM \"CustomerProfile\" c WHERE c.tenant_id = $1::uuid",
    )
    .bind(tenant_id)
    .fetch_one(&mut *conn)
    .await?;
    let products = sqlx::query(
        "SELECT COUNT(*)::text AS count FROM \"Product\" pr \
         WHERE pr.tenant_id = $1::uuid AND pr.\"isActive\" = true",
    )
    .bind(tenant_id)
    .fetch_one(&mut *conn)
    .await?;
    let recent = sqlx::query(AssertSqlSafe(format!(
        "SELECT o.id, o.\"displayId\", o.total::text AS total, \
         (o.\"createdAt\" AT TIME ZONE 'UTC') AS \"createdAt\", s.name AS \"statusName\", \
         (SELECT COUNT(*)::int FROM \"OrderItem\" oi \
          WHERE oi.tenant_id = $1::uuid AND oi.\"orderId\" = o.id) AS \"itemCount\" \
         FROM \"Order\" o JOIN \"OrderStatus\" s \
         ON s.id = o.\"statusId\" AND s.tenant_id = $1::uuid \
         WHERE o.tenant_id = $1::uuid AND o.\"trashedAt\" IS NULL \
         AND o.kind::text = 'SALE' {} \
         ORDER BY o.\"createdAt\" DESC, o.id DESC LIMIT 20",
        range("o", "createdAt", 2)
    )))
    .bind(tenant_id)
    .bind(s)
    .bind(e)
    .fetch_all(&mut *conn)
    .await?;
    Ok(StatsPieces {
        total_orders: count(&orders, "count"),
        total_revenue: dec(&revenue, "amount"),
        total_customers: count(&customers, "count"),
        total_products: count(&products, "count"),
        recent_orders: recent.iter().map(order_tile).collect(),
    })
}

fn order_tile(r: &sqlx::postgres::PgRow) -> Value {
    json!({
        "id": r.try_get::<String, _>("id").unwrap_or_default(),
        "displayId": r.try_get::<Option<String>, _>("displayId").ok().flatten(),
        "total": number(dec(r, "total")),
        "status": r.try_get::<String, _>("statusName").unwrap_or_default(),
        "itemCount": r.try_get::<i32, _>("itemCount").unwrap_or(0),
        "createdAt": iso_col(r, "createdAt"),
    })
}

/// Exact Decimal -> JSON number the way Node `Number(decimal)` renders.
pub fn number(d: Decimal) -> Value {
    d.to_string()
        .parse::<f64>()
        .ok()
        .and_then(serde_json::Number::from_f64)
        .map_or_else(|| json!(0), Value::Number)
}

pub(super) fn iso_col(r: &sqlx::postgres::PgRow, col: &str) -> Value {
    match r.try_get::<Option<OffsetDateTime>, _>(col) {
        Ok(Some(t)) => json!(
            t.format(&time::format_description::well_known::Rfc3339)
                .unwrap_or_default()
        ),
        _ => Value::Null,
    }
}

/// Dashboard analytics pieces (orders/revenue/pageviews in range).
pub struct AnalyticsPieces {
    /// SALE orders in range.
    pub orders: i64,
    /// Booked revenue in range (Σ Order.total; see sales_aggregates).
    pub revenue: Decimal,
    /// Page views in range.
    pub page_views: i64,
}

/// Node dashboard `analytics` (3 sites, one snapshot).
pub async fn dashboard_analytics(
    conn: &mut PgConnection,
    tenant_id: Uuid,
    start: Option<i64>,
    end: Option<i64>,
) -> Result<AnalyticsPieces, ApiError> {
    let (s, e) = (ts_opt(start), ts_opt(end));
    let orders = sqlx::query(AssertSqlSafe(format!(
        "SELECT COUNT(*)::text AS count FROM \"Order\" o \
         WHERE o.tenant_id = $1::uuid AND o.\"trashedAt\" IS NULL \
         AND o.kind::text = 'SALE' {}",
        range("o", "createdAt", 2)
    )))
    .bind(tenant_id)
    .bind(s)
    .bind(e)
    .fetch_one(&mut *conn)
    .await?;
    let revenue = sqlx::query(AssertSqlSafe(format!(
        "SELECT SUM(o.total)::text AS amount FROM \"Order\" o \
         WHERE o.tenant_id = $1::uuid \
         AND o.\"trashedAt\" IS NULL AND o.kind::text = 'SALE' {}",
        range("o", "createdAt", 2)
    )))
    .bind(tenant_id)
    .bind(s)
    .bind(e)
    .fetch_one(&mut *conn)
    .await?;
    let views = sqlx::query(AssertSqlSafe(format!(
        "SELECT COUNT(*)::text AS count FROM \"PageView\" pv \
         WHERE pv.tenant_id = $1::uuid {}",
        range("pv", "timestamp", 2)
    )))
    .bind(tenant_id)
    .bind(s)
    .bind(e)
    .fetch_one(&mut *conn)
    .await?;
    Ok(AnalyticsPieces {
        orders: count(&orders, "count"),
        revenue: dec(&revenue, "amount"),
        page_views: count(&views, "count"),
    })
}

/// Pending orders (pre-confirmation statuses), Node mapped shape.
pub async fn pending_orders(
    conn: &mut PgConnection,
    tenant_id: Uuid,
    status_ids: &[String],
    start: Option<i64>,
    end: Option<i64>,
) -> Result<Vec<Value>, ApiError> {
    let rows = sqlx::query(AssertSqlSafe(format!(
        "SELECT o.id, o.\"displayId\", o.total::text AS total, \
         o.\"customerFirstName\", o.\"customerLastName\", o.\"guestName\", \
         o.\"customerPhone\", o.\"guestPhone\", \
         (o.\"createdAt\" AT TIME ZONE 'UTC') AS \"createdAt\", s.name AS \"statusName\", \
         (SELECT COUNT(*)::int FROM \"OrderItem\" oi \
          WHERE oi.tenant_id = $1::uuid AND oi.\"orderId\" = o.id) AS \"itemCount\" \
         FROM \"Order\" o JOIN \"OrderStatus\" s \
         ON s.id = o.\"statusId\" AND s.tenant_id = $1::uuid \
         WHERE o.tenant_id = $1::uuid AND o.\"trashedAt\" IS NULL \
         AND o.kind::text = 'SALE' \
         AND o.\"statusId\" = ANY($2) {} \
         ORDER BY o.\"createdAt\" DESC, o.id DESC LIMIT 20",
        range("o", "createdAt", 3)
    )))
    .bind(tenant_id)
    .bind(status_ids)
    .bind(ts_opt(start))
    .bind(ts_opt(end))
    .fetch_all(&mut *conn)
    .await?;
    Ok(rows
        .iter()
        .map(|r| {
            let get = |c: &str| r.try_get::<Option<String>, _>(c).ok().flatten();
            json!({
                "id": r.try_get::<String, _>("id").unwrap_or_default(),
                "displayId": get("displayId"),
                "total": number(dec(r, "total")),
                "status": r.try_get::<String, _>("statusName").unwrap_or_default(),
                "customerName": ecomate_domain::analytics::pending_customer_name(
                    get("customerFirstName").as_deref(),
                    get("customerLastName").as_deref(),
                    get("guestName").as_deref(),
                ),
                "customerPhone": get("customerPhone").or_else(|| get("guestPhone")).unwrap_or_default(),
                "itemCount": r.try_get::<i32, _>("itemCount").unwrap_or(0),
                "createdAt": iso_col(r, "createdAt"),
            })
        })
        .collect())
}

/// Low-stock count + first 20 products, Node shape.
pub async fn low_stock(conn: &mut PgConnection, tenant_id: Uuid) -> Result<Value, ApiError> {
    let count_row = sqlx::query(
        "SELECT COUNT(*)::int AS count FROM \"Product\" pr \
         WHERE pr.tenant_id = $1::uuid AND pr.\"manageStock\" = true \
         AND pr.stock <= COALESCE(pr.\"lowStockQty\", 0)",
    )
    .bind(tenant_id)
    .fetch_one(&mut *conn)
    .await?;
    let rows = sqlx::query(
        "SELECT pr.id, pr.name, pr.slug, pr.sku, pr.stock, \
         pr.\"lowStockQty\", pr.images::text AS images \
         FROM \"Product\" pr WHERE pr.tenant_id = $1::uuid \
         AND pr.\"manageStock\" = true \
         AND pr.stock <= COALESCE(pr.\"lowStockQty\", 0) \
         ORDER BY pr.stock ASC, pr.id ASC LIMIT 20",
    )
    .bind(tenant_id)
    .fetch_all(&mut *conn)
    .await?;
    Ok(json!({
        "count": count_row.try_get::<i32, _>("count").unwrap_or(0),
        "products": rows.iter().map(|r| {
            let images = r.try_get::<Option<String>, _>("images").ok().flatten()
                .and_then(|s| serde_json::from_str::<Value>(&s).ok())
                .unwrap_or_else(|| json!([]));
            json!({
                "id": r.try_get::<String, _>("id").unwrap_or_default(),
                "name": r.try_get::<String, _>("name").unwrap_or_default(),
                "slug": r.try_get::<Option<String>, _>("slug").ok().flatten(),
                "sku": r.try_get::<Option<String>, _>("sku").ok().flatten(),
                "stock": r.try_get::<i32, _>("stock").unwrap_or(0),
                "lowStockQty": r.try_get::<Option<i32>, _>("lowStockQty").ok().flatten(),
                "images": images,
            })
        }).collect::<Vec<_>>(),
    }))
}

/// Top products by quantity (aggregate first, join once), Node shape.
pub async fn top_products(
    conn: &mut PgConnection,
    tenant_id: Uuid,
    start: Option<i64>,
    end: Option<i64>,
    limit: i64,
) -> Result<Vec<Value>, ApiError> {
    let rows = sqlx::query(AssertSqlSafe(format!(
        "SELECT agg.\"productId\" AS id, p.name, \
         COALESCE(NULLIF(p.images::json->>0, ''), '') AS image, agg.quantity FROM (\
         SELECT oi.\"productId\", SUM(oi.quantity)::int AS quantity \
         FROM \"OrderItem\" oi INNER JOIN \"Order\" o \
         ON o.id = oi.\"orderId\" AND o.tenant_id = $1::uuid AND o.\"trashedAt\" IS NULL \
         WHERE oi.tenant_id = $1::uuid AND oi.\"productId\" IS NOT NULL {} \
         GROUP BY oi.\"productId\" ORDER BY quantity DESC, oi.\"productId\" ASC LIMIT $4::int\
         ) agg INNER JOIN \"Product\" p \
         ON p.id = agg.\"productId\" AND p.tenant_id = $1::uuid \
         ORDER BY agg.quantity DESC, agg.\"productId\" ASC",
        range("o", "createdAt", 2)
    )))
    .bind(tenant_id)
    .bind(ts_opt(start))
    .bind(ts_opt(end))
    .bind(limit as i32)
    .fetch_all(&mut *conn)
    .await?;
    Ok(rows
        .iter()
        .map(|r| {
            json!({
                "id": r.try_get::<String, _>("id").unwrap_or_default(),
                "name": r.try_get::<String, _>("name").unwrap_or_default(),
                "image": r.try_get::<String, _>("image").unwrap_or_default(),
                "quantity": r.try_get::<i32, _>("quantity").unwrap_or(0),
            })
        })
        .collect())
}

/// Order status distribution: (status name, count, total amount).
pub async fn status_distribution(
    conn: &mut PgConnection,
    tenant_id: Uuid,
    start: Option<i64>,
    end: Option<i64>,
) -> Result<Vec<Value>, ApiError> {
    let groups = sqlx::query(AssertSqlSafe(format!(
        "SELECT o.\"statusId\", COUNT(*)::int AS \"_count\", \
         SUM(o.total)::text AS \"sumTotal\" FROM \"Order\" o \
         WHERE o.tenant_id = $1::uuid AND o.\"trashedAt\" IS NULL \
         AND o.kind::text = 'SALE' {} \
         GROUP BY o.\"statusId\" ORDER BY o.\"statusId\" ASC",
        range("o", "createdAt", 2)
    )))
    .bind(tenant_id)
    .bind(ts_opt(start))
    .bind(ts_opt(end))
    .fetch_all(&mut *conn)
    .await?;
    let statuses =
        sqlx::query("SELECT s.id, s.name FROM \"OrderStatus\" s WHERE s.tenant_id = $1::uuid")
            .bind(tenant_id)
            .fetch_all(&mut *conn)
            .await?;
    // OrderStatus.id / Order.statusId are TEXT in DDL.
    let name_of = |id: String| {
        statuses
            .iter()
            .find(|s| s.try_get::<String, _>("id").ok().as_deref() == Some(id.as_str()))
            .and_then(|s| s.try_get::<String, _>("name").ok())
            .unwrap_or_else(|| "Unknown".to_string())
    };
    Ok(groups
        .iter()
        .map(|g| {
            json!({
                "status": g.try_get::<String, _>("statusId").map(name_of).unwrap_or_else(|_| "Unknown".into()),
                "count": g.try_get::<i32, _>("_count").unwrap_or(0),
                "totalAmount": number(dec(g, "sumTotal")),
            })
        })
        .collect())
}

/// Revenue by payment method (gatewayCode), Node shape.
pub async fn revenue_by_method(
    conn: &mut PgConnection,
    tenant_id: Uuid,
    start: Option<i64>,
    end: Option<i64>,
) -> Result<Vec<Value>, ApiError> {
    let rows = sqlx::query(AssertSqlSafe(format!(
        "SELECT COALESCE(pay.\"gatewayCode\", 'unknown') AS method, \
         SUM(pay.amount)::text AS revenue FROM \"Payment\" pay \
         JOIN \"Order\" o ON o.id = pay.\"orderId\" AND o.tenant_id = $1::uuid \
         WHERE pay.tenant_id = $1::uuid AND pay.status::text = 'PAID' \
         AND o.kind::text = 'SALE' AND o.\"trashedAt\" IS NULL {} \
         GROUP BY pay.\"gatewayCode\" ORDER BY method ASC",
        range("pay", "createdAt", 2)
    )))
    .bind(tenant_id)
    .bind(ts_opt(start))
    .bind(ts_opt(end))
    .fetch_all(&mut *conn)
    .await?;
    Ok(rows
        .iter()
        .map(|r| {
            json!({
                "method": r.try_get::<String, _>("method").unwrap_or_default(),
                "revenue": number(dec(r, "revenue")),
            })
        })
        .collect())
}

/// New customers (latest 10 in range), legacy first/last shape.
pub async fn new_customers(
    conn: &mut PgConnection,
    tenant_id: Uuid,
    start: Option<i64>,
    end: Option<i64>,
) -> Result<Vec<Value>, ApiError> {
    let rows = sqlx::query(AssertSqlSafe(format!(
        "SELECT c.id, c.name, c.email, \
         (c.\"createdAt\" AT TIME ZONE 'UTC') AS \"createdAt\" \
         FROM \"CustomerProfile\" c WHERE c.tenant_id = $1::uuid {} \
         ORDER BY c.\"createdAt\" DESC, c.id DESC LIMIT 10",
        range("c", "createdAt", 2)
    )))
    .bind(tenant_id)
    .bind(ts_opt(start))
    .bind(ts_opt(end))
    .fetch_all(&mut *conn)
    .await?;
    Ok(rows
        .iter()
        .map(|r| {
            let name = r
                .try_get::<Option<String>, _>("name")
                .ok()
                .flatten()
                .unwrap_or_default();
            let (first, last) = ecomate_domain::analytics::split_customer_name(&name);
            json!({
                "id": r.try_get::<String, _>("id").unwrap_or_default(),
                "firstName": first,
                "lastName": last,
                "email": r.try_get::<Option<String>, _>("email").ok().flatten(),
                "createdAt": iso_col(r, "createdAt"),
            })
        })
        .collect())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn website_pred_dark_is_empty_live_binds() {
        assert_eq!(website_pred("o", 4, None), "");
        let pred = website_pred("o", 4, Some(Uuid::new_v4()));
        assert_eq!(pred, " AND o.website_id = $4::uuid");
    }

    #[test]
    fn pageview_pred_dark_is_empty_live_binds() {
        assert_eq!(pageview_website_pred(None), "");
        assert_eq!(
            pageview_website_pred(Some(Uuid::new_v4())),
            " AND website_id = $4::uuid"
        );
    }

    #[test]
    fn by_website_total_is_sum_of_rows_incl_unattributed() {
        let rows = vec![
            WebsiteSalesRow {
                website_id: Some(Uuid::new_v4()),
                website_name: Some("A".into()),
                orders: 3,
                revenue: Decimal::from(1500),
            },
            WebsiteSalesRow {
                website_id: Some(Uuid::new_v4()),
                website_name: Some("B".into()),
                orders: 2,
                revenue: Decimal::from(700),
            },
            WebsiteSalesRow {
                website_id: None,
                website_name: None,
                orders: 1,
                revenue: Decimal::from(300),
            },
        ];
        assert_eq!(website_sales_total(&rows), (6, Decimal::from(2500)));
        assert_eq!(website_sales_total(&[]), (0, Decimal::ZERO));
    }
}
