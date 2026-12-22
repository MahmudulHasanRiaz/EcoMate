//! Overview composition. Node: `analytics-overview.service.ts`
//! getOverview/buildBreakdowns. P&L + fulfillment reuse the same
//! compute; trend/comparison re-run computePnl over stripped inputs.
use axum::extract::{Extension, Query, State};
use ecomate_db::with_tenant;
use ecomate_domain::analytics::iso_string;
use rust_decimal::Decimal;
use serde_json::{Value, json};
use std::collections::HashMap;

use super::cohort::{
    CohortMode, OrderRow, fetch_booked, fetch_cash, fetch_orders, load_settlements,
};
use super::context::{
    bucket_edges, build_meta, fitting_granularity, granularity_name, number, resolve,
};
use super::dto::{ApiError, FilterQuery, HandlerResult, p8_enabled, reject_p8, validate};
use super::handlers::{BusinessAnalyticsState, read_opts, respond, tenant_uuid};
use super::handlers_fulfillment::{compute_fulfillment, settle_order};
use super::handlers_pnl::build_pnl;
use super::metric::{allocate_discount, resolve_return, resolve_revenue_event};
use super::pnl::{compute_pnl, envelop, segment_filter};
use crate::tenant_middleware::TenantContext;

const TOP_N: usize = 8;

fn strip(mut orders: Vec<OrderRow>) -> Vec<OrderRow> {
    for o in &mut orders {
        o.shipping_cost = None;
        o.shipping_cost_source = None;
        o.payments.clear();
        o.returns.clear();
        for i in &mut o.items {
            i.cost_snapshot = None;
            i.cost_type = None;
            i.addon_amount = Decimal::ZERO;
            i.addon_cost_amount = Decimal::ZERO;
        }
    }
    orders
}

type BreakdownMap = HashMap<String, (String, Decimal, i64)>;

fn top(map: &BreakdownMap, order: &[String]) -> Vec<Value> {
    let mut entries: Vec<(&String, &(String, Decimal, i64))> = order
        .iter()
        .filter_map(|k| map.get(k).map(|v| (k, v)))
        .collect();
    entries.sort_by_key(|a| std::cmp::Reverse(a.1.1));
    let mut rows: Vec<Value> = entries
        .iter()
        .take(TOP_N)
        .map(|(key, (label, net, orders))| {
            json!({"key": key, "label": label, "netSales": number(*net), "orders": orders})
        })
        .collect();
    if entries.len() > TOP_N {
        let rest = &entries[TOP_N..];
        rows.push(json!({
            "key": "other",
            "label": format!("Other ({})", rest.len()),
            "netSales": number(rest.iter().map(|(_, v)| v.1).sum::<Decimal>()),
            "orders": rest.iter().map(|(_, v)| v.2).sum::<i64>(),
        }));
    }
    rows
}

struct Breakdowns {
    maps: HashMap<&'static str, BreakdownMap>,
    orders: HashMap<&'static str, Vec<String>>,
}
impl Breakdowns {
    fn bump(&mut self, which: &'static str, key: &str, label: &str, net: Decimal) {
        let map = self.maps.entry(which).or_default();
        if !map.contains_key(key) {
            self.orders.entry(which).or_default().push(key.to_string());
            map.insert(key.to_string(), (label.to_string(), Decimal::ZERO, 0));
        }
        if let Some(e) = map.get_mut(key) {
            e.1 += net;
            e.2 += 1;
        }
    }
    fn rows(&self, which: &'static str) -> Vec<Value> {
        match (self.maps.get(which), self.orders.get(which)) {
            (Some(map), Some(order)) => top(map, order),
            _ => Vec::new(),
        }
    }
}

/// GET /api/business-analytics/overview
pub async fn overview(
    State(state): State<BusinessAnalyticsState>,
    ctx_ext: Option<Extension<TenantContext>>,
    Query(q): Query<FilterQuery>,
) -> HandlerResult {
    validate(&q)?;
    reject_p8(&q)?;
    let tenant_id = tenant_uuid(&ctx_ext)?;
    let ctx = resolve(&q)?;
    let (start, end) = (ctx.range.start_ms, ctx.range.end_ms);
    let (prev_start, prev_end) = (ctx.range.prev_start_ms, ctx.range.prev_end_ms);
    let requested = ctx.granularity;
    let effective = fitting_granularity(start, end, requested);

    let pnl_result = build_pnl(&state, tenant_id, &q, &ctx).await?;
    let pnl_env = envelop(&pnl_result, &ctx, &q);

    let (orders, booked, cash, fulfillment) =
        with_tenant(&state.db, tenant_id, read_opts(), |conn| {
            let q = q.clone();
            Box::pin(async move {
                let orders = fetch_orders(
                    conn,
                    tenant_id,
                    &q,
                    CohortMode::RecognisedStrip,
                    prev_start,
                    end,
                )
                .await?;
                let booked = fetch_booked(conn, tenant_id, &q, prev_start, end).await?;
                let cash = fetch_cash(conn, tenant_id, &q, prev_start, end).await?;
                // fulfillment card over recognised-in-range cohort
                let cohort: Vec<OrderRow> = orders
                    .iter()
                    .filter(|o| {
                        let rev = resolve_revenue_event(
                            &o.timeline,
                            o.dispatch_delivered_at_ms,
                            &o.status_name,
                        );
                        rev.recognised
                            && rev
                                .revenue_date_ms
                                .is_some_and(|at| at >= start && at <= end)
                    })
                    .cloned()
                    .collect();
                let cod: Vec<OrderRow> = cohort
                    .iter()
                    .filter(|o| o.payment_option_type.as_deref() == Some("CASH_ON_DELIVERY"))
                    .cloned()
                    .collect();
                let settlements = load_settlements(conn, tenant_id, &cod).await?;
                let rows: Vec<Value> = cohort
                    .iter()
                    .map(|o| settle_order(o, settlements.get(&o.id)))
                    .collect();
                Ok::<_, ApiError>((orders, booked, cash, compute_fulfillment(&rows)))
            })
        })
        .await?;

    let candidates = segment_filter(orders.clone(), q.customer_segment.as_deref(), start);
    let stripped = strip(candidates.clone());
    let empty_settlements = HashMap::new();
    let run = |s: i64, e: i64| compute_pnl(&stripped, &[], &[], &[], &[], &empty_settlements, s, e);
    let edges = bucket_edges(start, end, effective);
    let points: Vec<Value> = edges
        .iter()
        .map(|edge| {
            let r = run(edge.start_ms, edge.end_ms);
            json!({
                "bucketStart": iso_string(edge.start_ms),
                "label": edge.label,
                "netSales": number(r.net_sales),
                "grossSales": number(r.gross),
                "recognisedOrders": r.recognised_orders,
            })
        })
        .collect();
    let prev = run(prev_start, prev_end);
    let cur = run(start, end);
    let sum_booked = |s: i64, e: i64| -> Decimal {
        booked
            .iter()
            .filter(|(at, _)| *at >= s && *at <= e)
            .map(|(_, total)| *total)
            .sum()
    };
    let sum_cash = |s: i64, e: i64| -> Decimal {
        cash.iter()
            .filter(|p| p.created_at_ms >= s && p.created_at_ms <= e)
            .map(|p| p.amount)
            .sum()
    };
    let (cur_cash, prev_cash) = (sum_cash(start, end), sum_cash(prev_start, prev_end));
    let comparison = json!({
        "prevNetSales": number(prev.net_sales),
        "prevGrossProfit": number(prev.gross_profit),
        "prevRecognisedOrders": prev.recognised_orders,
        "prevCashCollected": number(prev_cash),
        "prevBooked": number(sum_booked(prev_start, prev_end)),
        "netSalesDelta": number(cur.net_sales - prev.net_sales),
        "netSalesDeltaPct": if prev.net_sales.is_zero() {
            Value::Null
        } else {
            number((cur.net_sales - prev.net_sales) / prev.net_sales.abs() * Decimal::from(100))
        },
        "recognisedDelta": cur.recognised_orders - prev.recognised_orders,
        "cashCollectedDelta": number(cur_cash - prev_cash),
    });

    // breakdowns over recognised cohort (candidates, unstripped dims)
    let mut bd = Breakdowns {
        maps: HashMap::new(),
        orders: HashMap::new(),
    };
    for order in &candidates {
        let rev = resolve_revenue_event(
            &order.timeline,
            order.dispatch_delivered_at_ms,
            &order.status_name,
        );
        if !rev.recognised
            || !rev
                .revenue_date_ms
                .is_some_and(|at| at >= start && at <= end)
        {
            continue;
        }
        let grosses: Vec<Decimal> = order
            .items
            .iter()
            .map(|i| i.price * Decimal::from(i.quantity))
            .collect();
        let nets: Vec<Decimal> = allocate_discount(&grosses, order.effective_discount())
            .iter()
            .map(|(_, net)| *net)
            .collect();
        let ret = resolve_return(&order.timeline, rev.revenue_date_ms);
        let mut order_net: Decimal = nets.iter().sum();
        if ret.reverses_revenue && ret.return_at_ms.is_some_and(|at| at >= start && at <= end) {
            order_net = Decimal::ZERO;
        } else {
            let was_returned = ret.reverses_revenue && ret.return_at_ms.is_some();
            if !was_returned {
                for refund in &order.refunds {
                    if refund.status != "completed" {
                        continue;
                    }
                    let at = refund.processed_at_ms.unwrap_or(refund.created_at_ms);
                    if at >= start && at <= end {
                        order_net -= refund.amount;
                    }
                }
            }
        }
        let unspecified = "unspecified";
        bd.bump(
            "bySalesChannel",
            order.sales_channel.as_deref().unwrap_or(unspecified),
            order.sales_channel.as_deref().unwrap_or(unspecified),
            order_net,
        );
        bd.bump(
            "bySource",
            order.source.as_deref().unwrap_or(unspecified),
            order.source.as_deref().unwrap_or(unspecified),
            order_net,
        );
        bd.bump(
            "byChannel",
            order.channel.as_deref().unwrap_or(unspecified),
            order.channel.as_deref().unwrap_or(unspecified),
            order_net,
        );
        bd.bump(
            "byChannelEntity",
            order.channel_entity.as_deref().unwrap_or(unspecified),
            order.channel_entity.as_deref().unwrap_or(unspecified),
            order_net,
        );
        bd.bump(
            "bySourcePlatform",
            order.source_slug.as_deref().unwrap_or(unspecified),
            order.source_slug.as_deref().unwrap_or(unspecified),
            order_net,
        );
        bd.bump(
            "byAcquisitionType",
            order.acquisition_type.as_deref().unwrap_or(unspecified),
            order.acquisition_type.as_deref().unwrap_or(unspecified),
            order_net,
        );
        bd.bump(
            "bySalesChannelType",
            order.sales_channel_type.as_deref().unwrap_or(unspecified),
            order.sales_channel_type.as_deref().unwrap_or(unspecified),
            order_net,
        );
        bd.bump(
            "byMarketingChannel",
            order.marketing_channel.as_deref().unwrap_or(unspecified),
            order.marketing_channel.as_deref().unwrap_or(unspecified),
            order_net,
        );
        for (idx, item) in order.items.iter().enumerate() {
            let hosts: Vec<Option<&(String, String)>> = if item.combo_components.is_empty() {
                vec![item.primary_category.as_ref()]
            } else {
                item.combo_components
                    .iter()
                    .map(|c| c.primary_category.as_ref())
                    .collect()
            };
            let share = nets.get(idx).copied().unwrap_or_default()
                / Decimal::from(hosts.len().max(1) as i64);
            for host in hosts {
                match host {
                    Some((id, name)) => bd.bump("byCategory", id, name, share),
                    None => bd.bump("byCategory", "uncategorised", "Uncategorised", share),
                }
            }
        }
    }
    let mut breakdowns = json!({
        "bySalesChannel": bd.rows("bySalesChannel"),
        "bySource": bd.rows("bySource"),
        "byChannel": bd.rows("byChannel"),
        "byChannelEntity": bd.rows("byChannelEntity"),
        "bySourcePlatform": bd.rows("bySourcePlatform"),
        "byAcquisitionType": bd.rows("byAcquisitionType"),
        "byCategory": bd.rows("byCategory"),
    });
    if p8_enabled() {
        breakdowns["bySalesChannelType"] = json!(bd.rows("bySalesChannelType"));
        breakdowns["byMarketingChannel"] = json!(bd.rows("byMarketingChannel"));
    }

    let data = json!({
        "pnl": pnl_env["data"],
        "fulfillment": {
            "totals": fulfillment["totals"],
            "coverage": fulfillment["coverage"],
            "gapBanner": fulfillment["gapBanner"],
            "panelNote": fulfillment["panelNote"].as_str().unwrap_or(""),
        },
        "comparison": comparison,
        "trend": {
            "requestedGranularity": granularity_name(requested),
            "granularity": granularity_name(effective),
            "points": points,
        },
        "breakdowns": breakdowns,
    });
    let meta = build_meta(
        &ctx,
        &q,
        pnl_env["meta"]["costCoverage"].clone(),
        pnl_env["meta"]["ladderState"].as_str().unwrap_or("actual"),
        json!({"breakdownTopN": 8, "trendBucketCap": 366}),
        "revenue-date (Delivered); refunds processedAt; trend + comparison reuse the ladder event dates; breakdowns over the recognised cohort",
    );
    respond(data, meta)
}
