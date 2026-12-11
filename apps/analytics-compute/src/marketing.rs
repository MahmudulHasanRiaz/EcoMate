//! Marketing attribution — pure ports from
//! `apps/backend/src/business-analytics/analytics-marketing.service.ts`:
//! `aggregateSourceRevenue`, `computeSegmentRevenue`,
//! `computeUnrecognisedSpend` (and `computeMarketingCost`, which is a
//! thin wrapper over `metric::marketing_period_cost` — see there).
//!
//! `MARKETING_UNATTRIBUTED` is `'unattributed'`
//! (`analytics-filter.dto.ts:47`). The P8 dual-read flag
//! (`newSalesChannelModelEnabled`) is not read here — the caller passes
//! `include_canonical` explicitly, so the flag stays a TS-side decision
//! and this core stays pure.

use crate::metric::TimelineEntry;
use crate::metric::{resolve_revenue_event, RevenueEventInput};
use chrono::{DateTime, SecondsFormat, Utc};
use rust_decimal::Decimal;
use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AttributedRevenueInput {
    pub source: String,
    pub channel: String,
    pub revenue: Decimal,
    /// P8 additive (§9.3 dual-read): canonical dimensions, populated by
    /// the service mapping only with the new-channel model flag on.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sales_channel_type: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub marketing_channel: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SourceRevenueRow {
    pub key: String,
    pub label: String,
    pub orders: u64,
    pub revenue: Decimal,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SourceRevenueResult {
    pub sources: Vec<SourceRevenueRow>,
    pub channels: Vec<SourceRevenueRow>,
    pub unattributed: SourceRevenueTotal,
    pub total: SourceRevenueTotal,
    /// P8 dual-read: present only with the flag on.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sales_channel_types: Option<Vec<SourceRevenueRow>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub marketing_channels: Option<Vec<SourceRevenueRow>>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SourceRevenueTotal {
    pub orders: u64,
    pub revenue: Decimal,
}

#[derive(Default)]
struct Group {
    orders: u64,
    revenue: Decimal,
}

/// Insertion-ordered grouping (first-seen key order, like a JS `Map`),
/// then a stable revenue-desc sort — matching TS `[...map.entries()].sort(
/// (a, b) => b.revenue - a.revenue)` exactly, including tie order.
fn group_rows(groups: &[(String, Group)]) -> Vec<SourceRevenueRow> {
    let mut rows: Vec<SourceRevenueRow> = groups
        .iter()
        .map(|(key, v)| SourceRevenueRow {
            key: key.clone(),
            label: key.clone(),
            orders: v.orders,
            revenue: v.revenue,
        })
        .collect();
    rows.sort_by_key(|a| std::cmp::Reverse(a.revenue));
    rows
}

fn accumulate(groups: &mut Vec<(String, Group)>, key: &str, revenue: Decimal) {
    match groups.iter_mut().find(|(k, _)| k == key) {
        Some((_, g)) => {
            g.orders += 1;
            g.revenue += revenue;
        }
        None => groups.push((key.to_string(), Group { orders: 1, revenue })),
    }
}

/// Recognised revenue grouped by Marketing Source and by sales channel.
pub fn aggregate_source_revenue(
    orders: &[AttributedRevenueInput],
    include_canonical: bool,
) -> SourceRevenueResult {
    let mut by_source: Vec<(String, Group)> = vec![];
    let mut by_channel: Vec<(String, Group)> = vec![];
    let mut by_sales_channel_type: Vec<(String, Group)> = vec![];
    let mut by_marketing_channel: Vec<(String, Group)> = vec![];
    let mut unattributed_orders = 0u64;
    let mut unattributed_revenue = Decimal::ZERO;
    for o in orders {
        accumulate(&mut by_source, &o.source, o.revenue);
        accumulate(&mut by_channel, &o.channel, o.revenue);
        if let Some(t) = &o.sales_channel_type {
            accumulate(&mut by_sales_channel_type, t, o.revenue);
        }
        if let Some(m) = &o.marketing_channel {
            accumulate(&mut by_marketing_channel, m, o.revenue);
        }
        if o.source == "unattributed" {
            unattributed_orders += 1;
            unattributed_revenue += o.revenue;
        }
    }
    SourceRevenueResult {
        sources: group_rows(&by_source),
        channels: group_rows(&by_channel),
        unattributed: SourceRevenueTotal {
            orders: unattributed_orders,
            revenue: unattributed_revenue,
        },
        total: SourceRevenueTotal {
            orders: orders.len() as u64,
            revenue: orders.iter().map(|o| o.revenue).sum(),
        },
        sales_channel_types: if include_canonical {
            Some(group_rows(&by_sales_channel_type))
        } else {
            None
        },
        marketing_channels: if include_canonical {
            Some(group_rows(&by_marketing_channel))
        } else {
            None
        },
    }
}

// ---------------------------------------------------------------------------
// New vs returning split (§2.7)
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SegmentRevenueEvent {
    pub key: String,
    pub at: DateTime<Utc>,
    pub revenue: Decimal,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SegmentRevenueResult {
    pub new_orders: u64,
    pub new_revenue: Decimal,
    pub returning_orders: u64,
    pub returning_revenue: Decimal,
    /// VIP is a subset of returning (of-which), never a third bucket.
    pub vip_orders: u64,
    pub vip_revenue: Decimal,
}

/// New vs returning recognised-revenue split (§2.7 boundary: first-ever
/// recognised in range → New, else Returning; VIP = returning + ≥N
/// lifetime). `vip_min_lifetime_recognised_orders` is
/// `VIP_MIN_LIFETIME_RECOGNISED_ORDERS` (= 5, analytics-filter.service.ts:39)
/// in the TS caller; taken as a parameter so the rule stays explicit.
pub fn compute_segment_revenue(
    events: &[SegmentRevenueEvent],
    range: (DateTime<Utc>, DateTime<Utc>),
    vip_min_lifetime_recognised_orders: u64,
) -> SegmentRevenueResult {
    struct Life {
        first_at: DateTime<Utc>,
        lifetime: u64,
        range_orders: u64,
        range_revenue: Decimal,
    }
    let mut lifetimes: Vec<(String, Life)> = vec![];
    for e in events {
        let in_range = e.at >= range.0 && e.at <= range.1;
        match lifetimes.iter_mut().find(|(k, _)| k == &e.key) {
            Some((_, life)) => {
                life.lifetime += 1;
                if e.at < life.first_at {
                    life.first_at = e.at;
                }
                if in_range {
                    life.range_orders += 1;
                    life.range_revenue += e.revenue;
                }
            }
            None => lifetimes.push((
                e.key.clone(),
                Life {
                    first_at: e.at,
                    lifetime: 1,
                    range_orders: if in_range { 1 } else { 0 },
                    range_revenue: if in_range { e.revenue } else { Decimal::ZERO },
                },
            )),
        }
    }
    let mut out = SegmentRevenueResult::default();
    for (_, life) in &lifetimes {
        if life.range_orders == 0 {
            continue;
        }
        if life.first_at >= range.0 {
            out.new_orders += life.range_orders;
            out.new_revenue += life.range_revenue;
        } else {
            out.returning_orders += life.range_orders;
            out.returning_revenue += life.range_revenue;
            if life.lifetime >= vip_min_lifetime_recognised_orders {
                out.vip_orders += life.range_orders;
                out.vip_revenue += life.range_revenue;
            }
        }
    }
    out
}

/// `VIP_MIN_LIFETIME_RECOGNISED_ORDERS` (analytics-filter.service.ts:39).
pub const VIP_MIN_LIFETIME_RECOGNISED_ORDERS: u64 = 5;

// ---------------------------------------------------------------------------
// Unrecognised spend
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AllocationInsightInput {
    pub order_id: String,
    pub display_id: String,
    pub status: String,
    pub timeline: Vec<TimelineEntry>,
    pub dispatch_delivered_at: Option<DateTime<Utc>>,
    pub allocated_cost: Decimal,
    pub calculated_at: DateTime<Utc>,
    pub campaign_id: String,
    pub campaign_name: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UnrecognisedSpendRow {
    pub order_id: String,
    pub display_id: String,
    pub status: String,
    pub campaign_id: String,
    pub campaign_name: String,
    pub allocated_cost: Decimal,
    /// TS `calculatedAt.toISOString()` (`2026-09-10T00:00:00.000Z`).
    pub calculated_at: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UnrecognisedSpendResult {
    pub amount: Decimal,
    pub allocations: u64,
    pub orders: u64,
    pub rows: Vec<UnrecognisedSpendRow>,
}

/// Spend on orders that never recognised revenue (cancelled/undelivered).
/// Lifetime classification (no range check): an order that recognised EVER
/// is excluded. Insight only — the caller must never add `amount` to a
/// ladder.
pub fn compute_unrecognised_spend(
    allocations: &[AllocationInsightInput],
) -> UnrecognisedSpendResult {
    let mut rows: Vec<UnrecognisedSpendRow> = vec![];
    let mut order_ids: Vec<String> = vec![];
    let mut amount = Decimal::ZERO;
    for a in allocations {
        let rev = resolve_revenue_event(&RevenueEventInput {
            timeline: &a.timeline,
            dispatch_delivered_at: a.dispatch_delivered_at,
            current_status: Some(&a.status),
        });
        if rev.recognised {
            continue;
        }
        amount += a.allocated_cost;
        if !order_ids.contains(&a.order_id) {
            order_ids.push(a.order_id.clone());
        }
        rows.push(UnrecognisedSpendRow {
            order_id: a.order_id.clone(),
            display_id: a.display_id.clone(),
            status: a.status.clone(),
            campaign_id: a.campaign_id.clone(),
            campaign_name: a.campaign_name.clone(),
            allocated_cost: a.allocated_cost,
            calculated_at: a.calculated_at.to_rfc3339_opts(SecondsFormat::Millis, true),
        });
    }
    rows.sort_by_key(|a| std::cmp::Reverse(a.allocated_cost));
    let allocations_count = rows.len() as u64;
    UnrecognisedSpendResult {
        amount,
        allocations: allocations_count,
        orders: order_ids.len() as u64,
        rows,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::time::parse_timestamp;
    use rust_decimal_macros::dec;

    fn dt(s: &str) -> DateTime<Utc> {
        parse_timestamp(s).unwrap()
    }

    #[test]
    fn aggregate_source_revenue_groups_and_sorts() {
        let r = aggregate_source_revenue(
            &[
                AttributedRevenueInput {
                    source: "facebook".to_string(),
                    channel: "FACEBOOK".to_string(),
                    revenue: dec!(1000),
                    sales_channel_type: None,
                    marketing_channel: None,
                },
                AttributedRevenueInput {
                    source: "facebook".to_string(),
                    channel: "FACEBOOK".to_string(),
                    revenue: dec!(500),
                    sales_channel_type: None,
                    marketing_channel: None,
                },
                AttributedRevenueInput {
                    source: "unattributed".to_string(),
                    channel: "WALK_IN".to_string(),
                    revenue: dec!(250),
                    sales_channel_type: None,
                    marketing_channel: None,
                },
            ],
            false,
        );
        assert_eq!(r.sources[0].key, "facebook");
        assert_eq!(r.sources[0].orders, 2);
        assert_eq!(r.sources[0].revenue, dec!(1500));
        assert_eq!(r.unattributed.orders, 1);
        assert_eq!(r.unattributed.revenue, dec!(250));
        assert_eq!(r.channels.len(), 2);
        assert_eq!(r.total.orders, 3);
        assert_eq!(r.total.revenue, dec!(1750));
        // Flag off: no canonical groupings exposed.
        assert_eq!(r.sales_channel_types, None);
        assert_eq!(r.marketing_channels, None);
    }

    #[test]
    fn aggregate_source_revenue_canonical_flag() {
        let r = aggregate_source_revenue(
            &[AttributedRevenueInput {
                source: "google".to_string(),
                channel: "CALL".to_string(),
                revenue: dec!(400),
                sales_channel_type: Some("WEBSITE".to_string()),
                marketing_channel: Some("SEARCH".to_string()),
            }],
            true,
        );
        assert_eq!(r.unattributed.orders, 0);
        let types = r.sales_channel_types.unwrap();
        assert_eq!(types[0].key, "WEBSITE");
        assert_eq!(types[0].revenue, dec!(400));
        assert_eq!(r.marketing_channels.unwrap()[0].key, "SEARCH");
    }

    #[test]
    fn segment_revenue_new_vs_returning_and_vip() {
        let range = (
            dt("2026-09-01T00:00:00+06:00"),
            dt("2026-09-30T23:59:59.999+06:00"),
        );
        let r = compute_segment_revenue(
            &[
                SegmentRevenueEvent {
                    key: "customer:N".to_string(),
                    at: dt("2026-09-10T10:00:00+06:00"),
                    revenue: dec!(1000),
                },
                SegmentRevenueEvent {
                    key: "customer:R".to_string(),
                    at: dt("2026-08-05T10:00:00+06:00"),
                    revenue: dec!(2000),
                },
                SegmentRevenueEvent {
                    key: "customer:R".to_string(),
                    at: dt("2026-09-12T10:00:00+06:00"),
                    revenue: dec!(500),
                },
            ],
            range,
            VIP_MIN_LIFETIME_RECOGNISED_ORDERS,
        );
        assert_eq!(r.new_orders, 1);
        assert_eq!(r.new_revenue, dec!(1000));
        assert_eq!(r.returning_orders, 1);
        assert_eq!(r.returning_revenue, dec!(500));
        assert_eq!(r.vip_orders, 0);

        // VIP: returning + ≥5 lifetime recognised orders.
        let mut events = vec![];
        for i in 0..5 {
            events.push(SegmentRevenueEvent {
                key: "customer:V".to_string(),
                at: dt(&format!("2026-08-0{}T10:00:00+06:00", i + 1)),
                revenue: dec!(100),
            });
        }
        events.push(SegmentRevenueEvent {
            key: "customer:V".to_string(),
            at: dt("2026-09-15T10:00:00+06:00"),
            revenue: dec!(700),
        });
        let r = compute_segment_revenue(&events, range, VIP_MIN_LIFETIME_RECOGNISED_ORDERS);
        assert_eq!(r.returning_orders, 1);
        assert_eq!(r.returning_revenue, dec!(700));
        assert_eq!(r.vip_orders, 1);
        assert_eq!(r.vip_revenue, dec!(700));
    }

    #[test]
    fn unrecognised_spend_excludes_recognised_orders() {
        let recognised = AllocationInsightInput {
            order_id: "o1".to_string(),
            display_id: "D1".to_string(),
            status: "Delivered".to_string(),
            timeline: vec![TimelineEntry::from_raw(
                "Delivered",
                "2026-09-10T10:00:00+06:00",
            )],
            dispatch_delivered_at: None,
            allocated_cost: dec!(500),
            calculated_at: dt("2026-09-10T10:00:00+06:00"),
            campaign_id: "c1".to_string(),
            campaign_name: "Camp".to_string(),
        };
        let mut cancelled = recognised.clone();
        cancelled.order_id = "o2".to_string();
        cancelled.display_id = "D2".to_string();
        cancelled.status = "Cancelled".to_string();
        cancelled.timeline = vec![TimelineEntry::from_raw(
            "Cancelled",
            "2026-09-10T10:00:00+06:00",
        )];
        cancelled.allocated_cost = dec!(300);
        let r = compute_unrecognised_spend(&[recognised, cancelled]);
        assert_eq!(r.amount, dec!(300));
        assert_eq!(r.allocations, 1);
        assert_eq!(r.orders, 1);
        assert_eq!(r.rows[0].order_id, "o2");
        assert_eq!(r.rows[0].calculated_at, "2026-09-10T04:00:00.000Z");
    }
}
