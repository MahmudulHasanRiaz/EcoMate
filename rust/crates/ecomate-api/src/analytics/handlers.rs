//! Thin analytics/dashboard handlers: extract -> tenant read tx ->
//! repo -> Node response shape. Guards (Roles + RequiresFeature
//! admin_analytics/admin_orders) run in the guard layer; route table
//! in mod.rs records each requirement. Cache read-through
//! (analytics:/analytics:dashboard: keys, TTL rules in domain) is a
//! wiring-lane seam: keys/TTL are ported, cache client not yet bound
//! here — responses are always computed fresh (never stale-wrong).

use std::sync::Arc;

use axum::Json;
use axum::extract::{Extension, Query, State};
use ecomate_core::error::HttpError;
use ecomate_db::{AccessMode, DbPool, TxOptions, with_tenant};
use ecomate_domain::analytics::{
    PENDING_ORDER_STATUS_NAMES, RangePreset, activity_status_counts, clamp_top_limit,
    cohort_status_counts, count_of, dhaka_day_range, end_of_dhaka_day, marketing_kpi_derived,
    resolve_analytics_range, sales_kpi_derived, share_percentage, start_of_dhaka_day,
};
use serde_json::{Value, json};
use uuid::Uuid;

use super::dto::{ApiError, HandlerResult, RangeQuery};
use super::repo::{self, number};
use super::repo_ops;
use crate::tenant_middleware::TenantContext;

/// Analytics/dashboard handler state.
#[derive(Clone)]
pub struct AnalyticsState {
    /// Tenant DB pool.
    pub db: Arc<DbPool>,
}

fn tenant_uuid(ctx: &Option<Extension<TenantContext>>) -> Result<Uuid, ApiError> {
    ctx.as_ref()
        .and_then(|Extension(c)| c.tenant_id.parse::<Uuid>().ok())
        .ok_or_else(|| ApiError(HttpError::forbidden("Tenant context required")))
}

fn read_opts() -> TxOptions {
    TxOptions {
        access_mode: AccessMode::ReadOnly,
        ..TxOptions::default()
    }
}

/// Node `getDateRange`: each bound from its OWN argument's Dhaka day;
/// absent = unbounded. Invalid date = Node Invalid Date (comparisons
/// false, empty result); here fail closed with 400 instead of
/// silently widening — documented divergence, golden pass to confirm.
fn date_range(q: &RangeQuery) -> Result<(Option<i64>, Option<i64>), ApiError> {
    let start = match &q.start_date {
        None => None,
        Some(s) => Some(
            dhaka_day_range(s)
                .ok_or_else(|| ApiError(HttpError::bad_request("Invalid startDate")))?
                .start_ms,
        ),
    };
    let end = match &q.end_date {
        None => None,
        Some(s) => Some(
            dhaka_day_range(s)
                .ok_or_else(|| ApiError(HttpError::bad_request("Invalid endDate")))?
                .end_ms,
        ),
    };
    Ok((start, end))
}

/// Phase 7 website filter: dark = None (param ignored);
/// flag on + malformed = 400, never silently all-websites.
fn website_filter(q: &RangeQuery) -> Result<Option<Uuid>, ApiError> {
    crate::website_commerce::parse_website_filter(
        q.website_id.as_deref(),
        crate::website_commerce::enabled(),
    )
    .map_err(|m| ApiError(HttpError::bad_request(&m)))
}

fn now_ms() -> i64 {
    time::OffsetDateTime::now_utc().unix_timestamp() * 1000
}

/// GET /api/analytics/sales-kpi
pub async fn sales_kpi(
    State(state): State<AnalyticsState>,
    ctx: Option<Extension<TenantContext>>,
    Query(q): Query<RangeQuery>,
) -> HandlerResult {
    let tenant_id = tenant_uuid(&ctx)?;
    let (start, end) = date_range(&q)?;
    let website = website_filter(&q)?;
    let agg = with_tenant(&state.db, tenant_id, read_opts(), |conn| {
        Box::pin(async move { repo::sales_aggregates(conn, tenant_id, start, end, website).await })
    })
    .await?;
    let derived = sales_kpi_derived(agg.total_revenue, agg.total_orders, agg.total_refunds);
    Ok(Json(json!({
        "totalRevenue": number(agg.total_revenue),
        "bookedAmount": number(agg.total_revenue),
        "bookedOrders": agg.total_orders,
        "totalOrders": agg.total_orders,
        "aov": number(derived.aov),
        "refundRate": number(derived.refund_rate),
        "totalRefunds": number(agg.total_refunds),
    })))
}

/// GET /api/analytics/revenue-trend — sparse Dhaka-day rows, as Node.
pub async fn revenue_trend(
    State(state): State<AnalyticsState>,
    ctx: Option<Extension<TenantContext>>,
    Query(q): Query<RangeQuery>,
) -> HandlerResult {
    let tenant_id = tenant_uuid(&ctx)?;
    let (start, end) = date_range(&q)?;
    let website = website_filter(&q)?;
    let rows = with_tenant(&state.db, tenant_id, read_opts(), |conn| {
        Box::pin(async move { repo::revenue_trend(conn, tenant_id, start, end, website).await })
    })
    .await?;
    Ok(Json(json!({
        "data": rows.into_iter()
            .map(|(date, revenue)| json!({ "date": date, "revenue": number(revenue) }))
            .collect::<Vec<_>>(),
    })))
}

/// GET /api/analytics/by-website — Phase 7 per-EcoMate-Website
/// sales report. Dark: `{enabled:false, data:[], total…0}` and
/// no website column is referenced. Live rows include the
/// unattributed (NULL) bucket; total = sum of all rows.
pub async fn by_website(
    State(state): State<AnalyticsState>,
    ctx: Option<Extension<TenantContext>>,
    Query(q): Query<RangeQuery>,
) -> HandlerResult {
    let tenant_id = tenant_uuid(&ctx)?;
    // Same preset range as business analytics when sent;
    // explicit dates / unbounded otherwise.
    let (start, end) = match q.preset.as_deref() {
        Some(p) => {
            let preset = RangePreset::parse(p)
                .ok_or_else(|| ApiError(HttpError::bad_request("Invalid preset")))?;
            let range = resolve_analytics_range(
                preset,
                q.start_date.as_deref(),
                q.end_date.as_deref(),
                now_ms(),
            )
            .map_err(|e| ApiError(HttpError::bad_request(e.to_string())))?;
            (Some(range.start_ms), Some(range.end_ms))
        }
        None => date_range(&q)?,
    };
    if !crate::website_commerce::enabled() {
        return Ok(Json(json!({
            "enabled": false, "data": [],
            "totalOrders": 0, "totalRevenue": 0,
        })));
    }
    let rows = with_tenant(&state.db, tenant_id, read_opts(), |conn| {
        Box::pin(async move { repo::sales_by_website(conn, tenant_id, start, end).await })
    })
    .await?;
    let (total_orders, total_revenue) = repo::website_sales_total(&rows);
    Ok(Json(json!({
        "enabled": true,
        "data": rows.into_iter().map(|r| json!({
            "websiteId": r.website_id,
            "websiteName": r.website_name,
            "orders": r.orders,
            "revenue": number(r.revenue),
        })).collect::<Vec<_>>(),
        "totalOrders": total_orders,
        "totalRevenue": number(total_revenue),
    })))
}

/// GET /api/analytics/marketing-kpi
pub async fn marketing_kpi(
    State(state): State<AnalyticsState>,
    ctx: Option<Extension<TenantContext>>,
    Query(q): Query<RangeQuery>,
) -> HandlerResult {
    let tenant_id = tenant_uuid(&ctx)?;
    let (start, end) = date_range(&q)?;
    let website = website_filter(&q)?;
    let agg = with_tenant(&state.db, tenant_id, read_opts(), |conn| {
        Box::pin(async move { repo::marketing_kpi(conn, tenant_id, start, end, website).await })
    })
    .await?;
    let derived = marketing_kpi_derived(agg.page_views, agg.sessions, agg.bounce_sessions);
    Ok(Json(json!({
        "pageViews": agg.page_views,
        "uniqueVisitors": agg.unique_visitors,
        "bounceRate": number(derived.bounce_rate),
        "pagesPerSession": number(derived.pages_per_session),
    })))
}

/// GET /api/analytics/traffic-sources
pub async fn traffic_sources(
    State(state): State<AnalyticsState>,
    ctx: Option<Extension<TenantContext>>,
    Query(q): Query<RangeQuery>,
) -> HandlerResult {
    let tenant_id = tenant_uuid(&ctx)?;
    let (start, end) = date_range(&q)?;
    let website = website_filter(&q)?;
    let rows = with_tenant(&state.db, tenant_id, read_opts(), |conn| {
        Box::pin(async move { repo::traffic_sources(conn, tenant_id, start, end, website).await })
    })
    .await?;
    let total: i64 = rows.iter().map(|(_, v)| v).sum();
    Ok(Json(json!({
        "sources": rows.into_iter().map(|(source, visits)| json!({
            "source": source,
            "visits": visits,
            "percentage": number(share_percentage(visits, total)),
        })).collect::<Vec<_>>(),
    })))
}

/// GET /api/dashboard/stats
pub async fn dashboard_stats(
    State(state): State<AnalyticsState>,
    ctx: Option<Extension<TenantContext>>,
    Query(q): Query<RangeQuery>,
) -> HandlerResult {
    let tenant_id = tenant_uuid(&ctx)?;
    let (start, end) = date_range(&q)?;
    let pieces = with_tenant(&state.db, tenant_id, read_opts(), |conn| {
        Box::pin(async move { repo::dashboard_stats(conn, tenant_id, start, end).await })
    })
    .await
    .map_err(|_| ApiError::failed("Failed to fetch dashboard stats"))?;
    Ok(Json(json!({
        "totalRevenue": number(pieces.total_revenue),
        "bookedAmount": number(pieces.total_revenue),
        "bookedOrders": pieces.total_orders,
        "totalOrders": pieces.total_orders,
        "totalCustomers": pieces.total_customers,
        "totalProducts": pieces.total_products,
        "recentOrders": pieces.recent_orders,
    })))
}

/// GET /api/dashboard/analytics — default range: last 30 days.
/// Node placeholders uniqueVisitors 0 / bounceRate "0%" preserved.
pub async fn dashboard_analytics(
    State(state): State<AnalyticsState>,
    ctx: Option<Extension<TenantContext>>,
    Query(q): Query<RangeQuery>,
) -> HandlerResult {
    let tenant_id = tenant_uuid(&ctx)?;
    let (start, end) = if q.start_date.is_none() && q.end_date.is_none() {
        (Some(now_ms() - 30 * 24 * 60 * 60 * 1000), None)
    } else {
        date_range(&q)?
    };
    let pieces = with_tenant(&state.db, tenant_id, read_opts(), |conn| {
        Box::pin(async move { repo::dashboard_analytics(conn, tenant_id, start, end).await })
    })
    .await
    .map_err(|_| ApiError::failed("Failed to fetch analytics"))?;
    Ok(Json(json!({
        "ordersLast30Days": pieces.orders,
        "revenueLast30Days": number(pieces.revenue),
        "bookedAmount": number(pieces.revenue),
        "bookedOrders": pieces.orders,
        "totalClicks": pieces.page_views,
        "uniqueVisitors": 0,
        "bounceRate": "0%",
    })))
}

/// GET /api/dashboard/pending-orders
pub async fn pending_orders(
    State(state): State<AnalyticsState>,
    ctx: Option<Extension<TenantContext>>,
    Query(q): Query<RangeQuery>,
) -> HandlerResult {
    let tenant_id = tenant_uuid(&ctx)?;
    let (start, end) = date_range(&q)?;
    let orders = with_tenant(&state.db, tenant_id, read_opts(), |conn| {
        Box::pin(async move {
            let ids =
                repo::status_ids_by_names(conn, tenant_id, &PENDING_ORDER_STATUS_NAMES).await?;
            if ids.is_empty() {
                return Ok(Vec::new());
            }
            repo::pending_orders(conn, tenant_id, &ids, start, end).await
        })
    })
    .await
    .map_err(|_| ApiError::failed("Failed to fetch pending orders"))?;
    Ok(Json(Value::Array(orders)))
}

/// GET /api/dashboard/low-stock
pub async fn low_stock(
    State(state): State<AnalyticsState>,
    ctx: Option<Extension<TenantContext>>,
) -> HandlerResult {
    let tenant_id = tenant_uuid(&ctx)?;
    let value = with_tenant(&state.db, tenant_id, read_opts(), |conn| {
        Box::pin(async move { repo::low_stock(conn, tenant_id).await })
    })
    .await
    .map_err(|_| ApiError::failed("Failed to fetch low stock products"))?;
    Ok(Json(value))
}

/// GET /api/dashboard/top-products?limit=
pub async fn top_products(
    State(state): State<AnalyticsState>,
    ctx: Option<Extension<TenantContext>>,
    Query(q): Query<RangeQuery>,
) -> HandlerResult {
    let tenant_id = tenant_uuid(&ctx)?;
    let (start, end) = date_range(&q)?;
    // Node: limit ? parseInt(limit) : 10, then clamp 1..=100.
    // parseInt garbage = NaN -> clamp keeps NaN in Node; here 10.
    let limit = clamp_top_limit(
        q.limit
            .as_deref()
            .and_then(|s| s.parse::<i64>().ok())
            .unwrap_or(10),
    );
    let rows = with_tenant(&state.db, tenant_id, read_opts(), |conn| {
        Box::pin(async move { repo::top_products(conn, tenant_id, start, end, limit).await })
    })
    .await
    .map_err(|_| ApiError::failed("Failed to fetch top products"))?;
    Ok(Json(Value::Array(rows)))
}

/// GET /api/dashboard/order-status-distribution
pub async fn order_status_distribution(
    State(state): State<AnalyticsState>,
    ctx: Option<Extension<TenantContext>>,
    Query(q): Query<RangeQuery>,
) -> HandlerResult {
    let tenant_id = tenant_uuid(&ctx)?;
    let (start, end) = date_range(&q)?;
    let rows = with_tenant(&state.db, tenant_id, read_opts(), |conn| {
        Box::pin(async move { repo::status_distribution(conn, tenant_id, start, end).await })
    })
    .await
    .map_err(|_| ApiError::failed("Failed to fetch order status distribution"))?;
    Ok(Json(Value::Array(rows)))
}

/// GET /api/dashboard/revenue-by-payment
pub async fn revenue_by_payment(
    State(state): State<AnalyticsState>,
    ctx: Option<Extension<TenantContext>>,
    Query(q): Query<RangeQuery>,
) -> HandlerResult {
    let tenant_id = tenant_uuid(&ctx)?;
    let (start, end) = date_range(&q)?;
    let rows = with_tenant(&state.db, tenant_id, read_opts(), |conn| {
        Box::pin(async move { repo::revenue_by_method(conn, tenant_id, start, end).await })
    })
    .await
    .map_err(|_| ApiError::failed("Failed to fetch revenue by payment method"))?;
    Ok(Json(Value::Array(rows)))
}

/// GET /api/dashboard/new-customers
pub async fn new_customers(
    State(state): State<AnalyticsState>,
    ctx: Option<Extension<TenantContext>>,
    Query(q): Query<RangeQuery>,
) -> HandlerResult {
    let tenant_id = tenant_uuid(&ctx)?;
    let (start, end) = date_range(&q)?;
    let rows = with_tenant(&state.db, tenant_id, read_opts(), |conn| {
        Box::pin(async move { repo::new_customers(conn, tenant_id, start, end).await })
    })
    .await
    .map_err(|_| ApiError::failed("Failed to fetch new customers"))?;
    Ok(Json(Value::Array(rows)))
}

/// GET /api/dashboard/pending-refunds
pub async fn pending_refunds(
    State(state): State<AnalyticsState>,
    ctx: Option<Extension<TenantContext>>,
) -> HandlerResult {
    let tenant_id = tenant_uuid(&ctx)?;
    let rows = with_tenant(&state.db, tenant_id, read_opts(), |conn| {
        Box::pin(async move { repo_ops::pending_refunds(conn, tenant_id).await })
    })
    .await
    .map_err(|_| ApiError::failed("Failed to fetch pending refunds"))?;
    Ok(Json(Value::Array(rows)))
}

/// GET /api/dashboard/pending-payments
pub async fn pending_payments(
    State(state): State<AnalyticsState>,
    ctx: Option<Extension<TenantContext>>,
) -> HandlerResult {
    let tenant_id = tenant_uuid(&ctx)?;
    let rows = with_tenant(&state.db, tenant_id, read_opts(), |conn| {
        Box::pin(async move { repo_ops::pending_payments(conn, tenant_id).await })
    })
    .await
    .map_err(|_| ApiError::failed("Failed to fetch pending payments"))?;
    Ok(Json(Value::Array(rows)))
}

/// GET /api/dashboard/pending-dispatch — Node returns full Order rows
/// via Prisma findMany (incl. capability secrets viewToken/
/// idempotencyKey). Deliberately NOT ported as-is: honest 501 until
/// the safe column set is decided (Node drizzle lane excluded it too).
pub async fn pending_dispatch() -> HandlerResult {
    Err(ApiError(HttpError::new(
        501,
        "pending-dispatch safe projection not yet decided",
    )))
}

fn kpi_response(
    pieces: &repo_ops::KpiPieces,
    status_counts: &[ecomate_domain::analytics::StatusCount],
) -> Value {
    json!({
        "newOrders": pieces.new_orders,
        "confirmed": count_of(status_counts, "Confirmed"),
        "packed": count_of(status_counts, "Packed"),
        "pickedUp": count_of(status_counts, "Shipping"),
        "delivered": count_of(status_counts, "Delivered"),
        "pendingPayments": pieces.pending_payments,
        "pendingRefunds": pieces.pending_refunds,
        "revenue": number(pieces.revenue),
        "statusCounts": status_counts.iter().map(|s| json!({
            "name": s.name, "count": s.count, "color": s.color, "sortOrder": s.sort_order,
        })).collect::<Vec<_>>(),
    })
}

/// Period resolution shared by operational/pipeline: start falls back
/// to epoch, end falls back to now (Node computeOperationalKpis).
fn period(q: &RangeQuery) -> Result<(i64, i64), ApiError> {
    let (start, end) = date_range(q)?;
    Ok((start.unwrap_or(0), end.unwrap_or_else(now_ms)))
}

/// GET /api/dashboard/operational-kpis (activity view)
pub async fn operational_kpis(
    State(state): State<AnalyticsState>,
    ctx: Option<Extension<TenantContext>>,
    Query(q): Query<RangeQuery>,
) -> HandlerResult {
    let tenant_id = tenant_uuid(&ctx)?;
    let (start, end) = period(&q)?;
    let r = with_tenant(&state.db, tenant_id, read_opts(), |conn| {
        Box::pin(async move { repo_ops::operational_kpis(conn, tenant_id, start, end).await })
    })
    .await
    .map_err(|e| {
        tracing::error!(error = ?e, "operational KPIs query failed");
        ApiError::failed("Failed to fetch operational KPIs")
    })?;
    let tiles = activity_status_counts(&r.statuses, &r.event_rows, r.pieces.new_orders);
    Ok(Json(kpi_response(&r.pieces, &tiles)))
}

/// GET /api/dashboard/operational-pipeline-kpis (cohort current state)
pub async fn operational_pipeline_kpis(
    State(state): State<AnalyticsState>,
    ctx: Option<Extension<TenantContext>>,
    Query(q): Query<RangeQuery>,
) -> HandlerResult {
    let tenant_id = tenant_uuid(&ctx)?;
    let (start, end) = period(&q)?;
    let r = with_tenant(&state.db, tenant_id, read_opts(), |conn| {
        Box::pin(async move { repo_ops::pipeline_kpis(conn, tenant_id, start, end).await })
    })
    .await
    .map_err(|e| {
        tracing::error!(error = ?e, "operational pipeline KPIs query failed");
        ApiError::failed("Failed to fetch operational pipeline KPIs")
    })?;
    let tiles = cohort_status_counts(&r.statuses, &r.groups);
    Ok(Json(kpi_response(&r.pieces, &tiles)))
}

/// GET /api/dashboard/today-kpi — alias: operational KPIs over
/// today's Dhaka range.
pub async fn today_kpi(
    State(state): State<AnalyticsState>,
    ctx: Option<Extension<TenantContext>>,
) -> HandlerResult {
    let tenant_id = tenant_uuid(&ctx)?;
    let now = now_ms();
    let (start, end) = (start_of_dhaka_day(now), end_of_dhaka_day(now));
    let r = with_tenant(&state.db, tenant_id, read_opts(), |conn| {
        Box::pin(async move { repo_ops::operational_kpis(conn, tenant_id, start, end).await })
    })
    .await
    .map_err(|e| {
        tracing::error!(error = ?e, "operational KPIs query failed");
        ApiError::failed("Failed to fetch operational KPIs")
    })?;
    let tiles = activity_status_counts(&r.statuses, &r.event_rows, r.pieces.new_orders);
    Ok(Json(kpi_response(&r.pieces, &tiles)))
}

/// GET /api/dashboard/activity-log
pub async fn activity_log(
    State(state): State<AnalyticsState>,
    ctx: Option<Extension<TenantContext>>,
) -> HandlerResult {
    let tenant_id = tenant_uuid(&ctx)?;
    let rows = with_tenant(&state.db, tenant_id, read_opts(), |conn| {
        Box::pin(async move { repo_ops::activity_log(conn, tenant_id).await })
    })
    .await
    .map_err(|_| ApiError::failed("Failed to fetch activity log"))?;
    Ok(Json(Value::Array(rows)))
}
