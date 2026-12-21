//! Pure analytics rules: KPI maths, bucketing, cache policy, status tiles.
//!
//! Node evidence: `analytics.service.ts` (KPI formulas),
//! `analytics-envelope.util.ts` (TTL/key), `dashboard.service.ts`
//! (status tile mapping, counting principles).

use std::collections::BTreeMap;

use rust_decimal::{Decimal, RoundingStrategy};

use super::model::{DAY_MS, dhaka_date_string, start_of_dhaka_day};

/// Round to 2dp the Node way: `Math.round(x * 100) / 100`.
/// Math.round is half toward +infinity; analytics values are
/// non-negative, where that equals HALF_UP. Exact Decimal in,
/// exact Decimal out — Node float residue is NOT replicated
/// (Boss decision: money exact, divergences reported).
pub fn round2(value: Decimal) -> Decimal {
    value.round_dp_with_strategy(2, RoundingStrategy::MidpointAwayFromZero)
}

/// Sales KPI derived numbers. Node `getSalesKpi`:
/// aov = round2(revenue/orders), refundRate = round2(refunds/revenue*100)
/// (Node: `Math.round(ratio * 10000) / 100`), 0 when denominator is 0.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct SalesKpiDerived {
    /// Average order value, 2dp.
    pub aov: Decimal,
    /// Refund rate percent, 2dp.
    pub refund_rate: Decimal,
}

/// Compute AOV + refund rate from exact aggregates.
pub fn sales_kpi_derived(
    total_revenue: Decimal,
    total_orders: i64,
    total_refunds: Decimal,
) -> SalesKpiDerived {
    let aov = if total_orders > 0 {
        round2(total_revenue / Decimal::from(total_orders))
    } else {
        Decimal::ZERO
    };
    let refund_rate = if total_revenue > Decimal::ZERO {
        round2(total_refunds / total_revenue * Decimal::from(100))
    } else {
        Decimal::ZERO
    };
    SalesKpiDerived { aov, refund_rate }
}

/// Marketing KPI derived numbers. Node `getMarketingKpi`:
/// bounceRate = round2(bounce/sessions*100),
/// pagesPerSession = round2(pageViews/sessions), 0 when sessions = 0.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct MarketingKpiDerived {
    /// Bounce rate percent, 2dp.
    pub bounce_rate: Decimal,
    /// Pages per session, 2dp.
    pub pages_per_session: Decimal,
}

/// Compute bounce rate + pages/session from session aggregates.
pub fn marketing_kpi_derived(
    page_views: i64,
    sessions: i64,
    bounce_sessions: i64,
) -> MarketingKpiDerived {
    if sessions <= 0 {
        return MarketingKpiDerived {
            bounce_rate: Decimal::ZERO,
            pages_per_session: Decimal::ZERO,
        };
    }
    MarketingKpiDerived {
        bounce_rate: round2(
            Decimal::from(bounce_sessions) / Decimal::from(sessions) * Decimal::from(100),
        ),
        pages_per_session: round2(Decimal::from(page_views) / Decimal::from(sessions)),
    }
}

/// Traffic-source share percent, 2dp. Node `getTrafficSources`.
pub fn share_percentage(part: i64, total: i64) -> Decimal {
    if total <= 0 {
        return Decimal::ZERO;
    }
    round2(Decimal::from(part) / Decimal::from(total) * Decimal::from(100))
}

/// One day bucket of a trend series.
#[derive(Debug, Clone, PartialEq)]
pub struct DayBucket {
    /// Dhaka date `YYYY-MM-DD`.
    pub date: String,
    /// Bucket value (exact).
    pub value: Decimal,
}

/// Zero-fill a sparse Dhaka-day series across `[start_ms, end_ms]`.
/// Node revenue-trend returns sparse rows only; trend consumers that
/// need a continuous axis use this. Rows keyed by Dhaka date string;
/// duplicate keys sum (defensive — SQL groups already).
pub fn fill_day_series(start_ms: i64, end_ms: i64, rows: &[(String, Decimal)]) -> Vec<DayBucket> {
    let mut by_date: BTreeMap<&str, Decimal> = BTreeMap::new();
    for (date, value) in rows {
        *by_date.entry(date.as_str()).or_default() += *value;
    }
    let mut out = Vec::new();
    let mut day = start_of_dhaka_day(start_ms);
    let last = start_of_dhaka_day(end_ms);
    while day <= last {
        let date = dhaka_date_string(day);
        let value = by_date.get(date.as_str()).copied().unwrap_or_default();
        out.push(DayBucket { date, value });
        day += DAY_MS;
    }
    out
}

/// Cache TTL: 60s live / 15min closed. Node `analyticsCacheTtlMs`:
/// live when range end is within the last 5 minutes (or future).
pub fn analytics_cache_ttl_ms(range_end_ms: i64, now_ms: i64) -> i64 {
    if range_end_ms >= now_ms - 5 * 60_000 {
        60_000
    } else {
        15 * 60_000
    }
}

/// Analytics cache key. Node `analyticsCacheKey`: endpoint + sorted
/// non-empty filter entries as JSON + channel-model flag suffix.
/// Tenant scoping is added by the cache layer (`t:<tenantId>:`),
/// never by this key — same as Node.
pub fn analytics_cache_key(
    endpoint: &str,
    filters: &[(&str, Option<&str>)],
    channel_model_enabled: bool,
) -> String {
    let mut entries: Vec<(&str, &str)> = filters
        .iter()
        .filter_map(|(k, v)| v.filter(|s| !s.is_empty()).map(|s| (*k, s)))
        .collect();
    entries.sort_by(|a, b| a.0.cmp(b.0));
    let json = serde_json::to_string(&entries).unwrap_or_else(|_| "[]".to_string());
    format!(
        "analytics:{endpoint}:{json}:ch{}",
        u8::from(channel_model_enabled)
    )
}

/// Dashboard cache key. Node `dashboardCacheKey`: deliberately under
/// the `analytics:` prefix so `invalidateAnalytics()` covers it.
pub fn dashboard_cache_key(endpoint: &str, params: &[(&str, Option<&str>)]) -> String {
    let mut entries: Vec<(&str, &str)> = params
        .iter()
        .filter_map(|(k, v)| v.filter(|s| !s.is_empty()).map(|s| (*k, s)))
        .collect();
    entries.sort_by(|a, b| a.0.cmp(b.0));
    let json = serde_json::to_string(&entries).unwrap_or_else(|_| "[]".to_string());
    format!("analytics:dashboard:{endpoint}:{json}")
}

/// One configured order-status tile. Node: `StatusCount`.
#[derive(Debug, Clone, PartialEq)]
pub struct StatusCount {
    /// Status name as configured.
    pub name: String,
    /// Orders in / entered this status.
    pub count: i64,
    /// Configured colour.
    pub color: String,
    /// Configured sort order.
    pub sort_order: i64,
}

/// Activity tiles: DISTINCT orders that entered each status in period.
/// Event rows arrive already normalized (DELIVERED→Delivered,
/// PICKED_UP→Shipping in SQL); this is a straight lookup — never sum
/// spellings, never max. `Pending` = orders created in period.
/// Node: `activityStatusCounts`.
pub fn activity_status_counts(
    statuses: &[(String, String, i64)],
    event_rows: &[(Option<String>, i64)],
    new_orders: i64,
) -> Vec<StatusCount> {
    let mut events: BTreeMap<&str, i64> = BTreeMap::new();
    for (status, orders) in event_rows {
        if let Some(s) = status {
            *events.entry(s.as_str()).or_default() += orders;
        }
    }
    statuses
        .iter()
        .map(|(name, color, sort_order)| StatusCount {
            count: if name == "Pending" {
                new_orders
            } else {
                events.get(name.as_str()).copied().unwrap_or(0)
            },
            name: name.clone(),
            color: color.clone(),
            sort_order: *sort_order,
        })
        .collect()
}

/// Pipeline tiles: period cohort's current state, one tile per
/// configured status incl. zero counts. Node: `mapCohortStatusCounts`.
pub fn cohort_status_counts(
    statuses: &[(String, String, String, i64)],
    groups: &[(String, i64)],
) -> Vec<StatusCount> {
    let by_id: BTreeMap<&str, i64> = groups.iter().map(|(id, c)| (id.as_str(), *c)).collect();
    statuses
        .iter()
        .map(|(id, name, color, sort_order)| StatusCount {
            count: by_id.get(id.as_str()).copied().unwrap_or(0),
            name: name.clone(),
            color: color.clone(),
            sort_order: *sort_order,
        })
        .collect()
}

/// Count for one status out of a distribution (0 when absent).
pub fn count_of(status_counts: &[StatusCount], name: &str) -> i64 {
    status_counts
        .iter()
        .find(|s| s.name == name)
        .map_or(0, |s| s.count)
}

/// Pre-confirmation statuses awaiting action. Node:
/// `PENDING_ORDER_STATUS_NAMES`.
pub const PENDING_ORDER_STATUS_NAMES: [&str; 4] =
    ["Pending", "Payment Pending", "Recall", "No Response"];
/// Orders awaiting dispatch sit in Confirmed. Node:
/// `PENDING_DISPATCH_STATUS_NAMES`.
pub const PENDING_DISPATCH_STATUS_NAMES: [&str; 1] = ["Confirmed"];

/// Split a customer display name into legacy first/last shape.
/// Node `getNewCustomers`: trim, split on whitespace runs.
pub fn split_customer_name(name: &str) -> (String, String) {
    let mut parts = name.split_whitespace();
    let first = parts.next().unwrap_or("").to_string();
    let last = parts.collect::<Vec<_>>().join(" ");
    (first, last)
}

/// Pending-order customer display name from order-time snapshot.
/// Node `getPendingOrders`: first+last, else guestName, else Unknown.
pub fn pending_customer_name(
    first: Option<&str>,
    last: Option<&str>,
    guest: Option<&str>,
) -> String {
    let joined = [first, last]
        .into_iter()
        .flatten()
        .filter(|s| !s.is_empty())
        .collect::<Vec<_>>()
        .join(" ");
    if !joined.is_empty() {
        joined
    } else {
        guest
            .filter(|s| !s.is_empty())
            .unwrap_or("Unknown")
            .to_string()
    }
}

/// Clamp top-products limit. Node: `Math.max(1, Math.min(100, limit))`.
pub fn clamp_top_limit(limit: i64) -> i64 {
    limit.clamp(1, 100)
}
