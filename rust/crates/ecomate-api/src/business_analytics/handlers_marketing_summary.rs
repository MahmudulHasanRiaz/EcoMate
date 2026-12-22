//! Marketing summary + campaigns. Node:
//! `analytics-marketing.service.ts` getSummary/getCampaigns.
use axum::extract::{Extension, Query, State};
use ecomate_db::with_tenant;
use ecomate_domain::analytics::iso_string;
use rust_decimal::Decimal;
use serde_json::{Value, json};
use sqlx::Row;
use std::collections::{HashMap, HashSet};

use super::cohort::{CohortMode, fetch_consumptions, fetch_orders};
use super::context::{Ctx, build_meta, kpi_no_data, kpi_ok_date_basis, kpi_zero, number, resolve};
use super::dto::{ApiError, FilterQuery, HandlerResult, p8_enabled, reject_p8, validate};
use super::handlers::{BusinessAnalyticsState, read_opts, respond, tenant_uuid};
use super::metric::{
    allocate_discount, customer_key, marketing_period_cost, resolve_revenue_event,
};
use super::repo::{epoch_ms, text, ts};
use crate::tenant_middleware::TenantContext;

const SPEND_DATE_BASIS_STATEMENT: &str = "P&L Marketing Cost counts Σ MarketingConsumption.calculatedCost dated by spendDate only. Rows with no spendDate are excluded from every period total.";
const ALLOCATED_AT_NOTE: &str = "allocatedAt and calculatedAt are never financial dates — shown as reference only, excluded from every total.";
pub(crate) const ATTRIBUTION_MISMATCH_STATEMENT: &str = "Attribution views sit on their own date basis (insight date and attribution date), not the P&L spend-date basis. A period-by-period mismatch against P&L Marketing Cost is expected by design; agreement is verified date-independently (R8).";
const UNRECOGNISED_SPEND_NOTE: &str = "Spend allocated to orders that never recognised revenue (cancelled or undelivered). An insight only — never folded into the P&L ladder.";
const DATE_BASIS_RECOGNISED: &str = "Delivered transition — the P&L cohort";

pub(crate) fn meta(ctx: &Ctx, q: &FilterQuery, cost: &super::metric::MarketingPeriodCost) -> Value {
    build_meta(
        ctx,
        q,
        json!({"marketing": {
            "datedRows": cost.dated_rows, "undatedRows": cost.undated_rows,
            "datedAmount": number(cost.dated_amount),
            "undatedAmount": number(cost.undated_amount),
        }}),
        if cost.undated_rows > 0 {
            "unavailable"
        } else {
            "actual"
        },
        json!({"vipMinLifetimeRecognisedOrders": 5}),
        "P&L cost spendDate; source/channel/segment revenue Delivered transition; campaign tree insight date + Order.createdAt + spendDate; allocation insights calculatedAt",
    )
}

fn group_rows(entries: Vec<(String, i64, Decimal)>) -> Vec<Value> {
    let mut map: HashMap<String, (i64, Decimal)> = HashMap::new();
    let mut order: Vec<String> = Vec::new();
    for (key, orders, revenue) in entries {
        let e = map.entry(key.clone()).or_insert_with(|| {
            order.push(key);
            (0, Decimal::ZERO)
        });
        e.0 += orders;
        e.1 += revenue;
    }
    let mut rows: Vec<(String, i64, Decimal)> = order
        .into_iter()
        .map(|k| {
            let (o, r) = map[&k];
            (k, o, r)
        })
        .collect();
    rows.sort_by_key(|a| std::cmp::Reverse(a.2));
    rows.into_iter()
        .map(|(key, orders, revenue)| {
            json!({"key": key, "label": key, "orders": orders, "revenue": number(revenue)})
        })
        .collect()
}

/// GET /api/business-analytics/marketing/summary
pub async fn marketing_summary(
    State(state): State<BusinessAnalyticsState>,
    ctx_ext: Option<Extension<TenantContext>>,
    Query(q): Query<FilterQuery>,
) -> HandlerResult {
    validate(&q)?;
    reject_p8(&q)?;
    let tenant_id = tenant_uuid(&ctx_ext)?;
    let ctx = resolve(&q)?;
    let (start, end) = (ctx.range.start_ms, ctx.range.end_ms);
    let (consumptions, orders, utm, allocations) =
        with_tenant(&state.db, tenant_id, read_opts(), |conn| {
            let q = q.clone();
            Box::pin(async move {
                let consumptions = fetch_consumptions(conn, tenant_id, start, end).await?;
                let orders = fetch_orders(
                    conn,
                    tenant_id,
                    &q,
                    CohortMode::RecognisedLifetime,
                    start,
                    end,
                )
                .await?;
                let tokens: Vec<String> = orders
                    .iter()
                    .filter_map(|o| o.tracking_session_id.clone())
                    .collect();
                let mut utm: HashMap<String, Option<String>> = HashMap::new();
                if !tokens.is_empty() {
                    let rows = sqlx::query(
                        "SELECT ms.\"sessionToken\" AS tok, ms.\"utmSource\" AS utm \
                         FROM \"MarketingSession\" ms \
                         WHERE ms.tenant_id = $1::uuid AND ms.\"sessionToken\" = ANY($2)",
                    )
                    .bind(tenant_id)
                    .bind(&tokens)
                    .fetch_all(&mut *conn)
                    .await?;
                    for r in &rows {
                        if let Some(tok) = text(r, "tok") {
                            utm.insert(tok, text(r, "utm"));
                        }
                    }
                }
                let alloc_rows = sqlx::query(sqlx::AssertSqlSafe(format!(
                    "SELECT mca.\"allocatedCost\"::text AS cost, {} AS calc_ms, \
                     mca.\"campaignId\" AS camp, camp.name AS camp_name, \
                     o.id AS oid, o.\"displayId\" AS did, st.name AS sname, o.timeline AS tl, \
                     (SELECT max(extract(epoch from (d.\"deliveredAt\" AT TIME ZONE 'UTC'))*1000)::bigint \
                        FROM \"Dispatch\" d WHERE d.tenant_id = $1::uuid AND d.\"orderId\" = o.id) AS dms \
                     FROM \"MarketingCostAllocation\" mca \
                     JOIN \"Order\" o ON o.id = mca.\"orderId\" AND o.tenant_id = $1::uuid \
                     LEFT JOIN \"MarketingCampaign\" camp ON camp.id = mca.\"campaignId\" AND camp.tenant_id = $1::uuid \
                     LEFT JOIN \"OrderStatus\" st ON st.id = o.\"statusId\" AND st.tenant_id = $1::uuid \
                     WHERE mca.tenant_id = $1::uuid AND o.\"trashedAt\" IS NULL \
                     AND mca.\"calculatedAt\" >= ($2::timestamptz AT TIME ZONE 'UTC') \
                     AND mca.\"calculatedAt\" <= ($3::timestamptz AT TIME ZONE 'UTC')",
                    epoch_ms("mca.\"calculatedAt\"")
                )))
                .bind(tenant_id)
                .bind(ts(start))
                .bind(ts(end))
                .fetch_all(&mut *conn)
                .await?;
                let allocations: Vec<Value> = alloc_rows
                    .iter()
                    .map(|r| {
                        json!({
                            "cost": text(r, "cost"), "calcMs": r.try_get::<Option<i64>, _>("calc_ms").ok().flatten(),
                            "campaignId": text(r, "camp"), "campaignName": text(r, "camp_name"),
                            "orderId": text(r, "oid"), "displayId": text(r, "did"),
                            "status": text(r, "sname"), "timeline": r.try_get::<Value, _>("tl").unwrap_or(Value::Null),
                            "dispatchMs": r.try_get::<Option<i64>, _>("dms").ok().flatten(),
                        })
                    })
                    .collect();
                Ok::<_, ApiError>((consumptions, orders, utm, allocations))
            })
        })
        .await?;
    let cost = marketing_period_cost(&consumptions, start, end);
    // candidates
    struct Cand {
        revenue: Decimal,
        revenue_date: Option<i64>,
        key: String,
        source: String,
        channel: String,
        sct: String,
        mc: String,
    }
    let candidates: Vec<Cand> = orders
        .iter()
        .map(|o| {
            let grosses: Vec<Decimal> = o
                .items
                .iter()
                .map(|i| i.price * Decimal::from(i.quantity))
                .collect();
            let revenue: Decimal = allocate_discount(&grosses, o.effective_discount())
                .iter()
                .map(|(_, net)| *net)
                .sum();
            let rev =
                resolve_revenue_event(&o.timeline, o.dispatch_delivered_at_ms, &o.status_name);
            let source = o
                .attribution_slug
                .clone()
                .filter(|s| !s.is_empty())
                .or_else(|| {
                    o.tracking_session_id
                        .as_ref()
                        .and_then(|t| utm.get(t).cloned().flatten())
                        .filter(|s| !s.is_empty())
                })
                .unwrap_or_else(|| "unattributed".to_string());
            Cand {
                revenue,
                revenue_date: if rev.recognised {
                    rev.revenue_date_ms
                } else {
                    None
                },
                key: customer_key(
                    o.customer_id.as_deref(),
                    o.customer_phone.as_deref(),
                    o.guest_phone.as_deref(),
                ),
                source,
                channel: o
                    .sales_channel
                    .clone()
                    .unwrap_or_else(|| "unspecified".to_string()),
                sct: o
                    .sales_channel_type
                    .clone()
                    .unwrap_or_else(|| "unspecified".to_string()),
                mc: o
                    .marketing_channel
                    .clone()
                    .unwrap_or_else(|| "unspecified".to_string()),
            }
        })
        .collect();
    let mut in_cohort: Vec<&Cand> = candidates
        .iter()
        .filter(|c| c.revenue_date.is_some_and(|d| d >= start && d <= end))
        .collect();
    if let Some(segment) = &q.customer_segment {
        // history over candidates (Node)
        let mut history: HashMap<String, (i64, i64)> = HashMap::new();
        for c in &candidates {
            if let Some(at) = c.revenue_date {
                let e = history.entry(c.key.clone()).or_insert((at, 0));
                e.1 += 1;
                if at < e.0 {
                    e.0 = at;
                }
            }
        }
        in_cohort.retain(|c| {
            let seg = match history.get(&c.key) {
                Some((first, lifetime)) => {
                    if *first >= start {
                        "new"
                    } else if *lifetime >= 5 {
                        "vip"
                    } else {
                        "returning"
                    }
                }
                None => "new",
            };
            seg == segment.as_str()
        });
    }
    let sources = group_rows(
        in_cohort
            .iter()
            .map(|c| (c.source.clone(), 1, c.revenue))
            .collect(),
    );
    let channels = group_rows(
        in_cohort
            .iter()
            .map(|c| (c.channel.clone(), 1, c.revenue))
            .collect(),
    );
    let (un_orders, un_revenue) = in_cohort
        .iter()
        .filter(|c| c.source == "unattributed")
        .fold((0i64, Decimal::ZERO), |(o, r), c| (o + 1, r + c.revenue));
    // segments over candidates
    let mut lifetimes: HashMap<String, (i64, i64, i64, Decimal)> = HashMap::new();
    for c in &candidates {
        let Some(at) = c.revenue_date else { continue };
        let e = lifetimes
            .entry(c.key.clone())
            .or_insert((at, 0, 0, Decimal::ZERO));
        e.1 += 1;
        if at < e.0 {
            e.0 = at;
        }
        if at >= start && at <= end {
            e.2 += 1;
            e.3 += c.revenue;
        }
    }
    let (mut new_o, mut new_r, mut ret_o, mut ret_r, mut vip_o, mut vip_r) = (
        0i64,
        Decimal::ZERO,
        0i64,
        Decimal::ZERO,
        0i64,
        Decimal::ZERO,
    );
    for (first, lifetime, range_orders, range_revenue) in lifetimes.values() {
        if *range_orders == 0 {
            continue;
        }
        if *first >= start {
            new_o += range_orders;
            new_r += range_revenue;
        } else {
            ret_o += range_orders;
            ret_r += range_revenue;
            if *lifetime >= 5 {
                vip_o += range_orders;
                vip_r += range_revenue;
            }
        }
    }
    // unrecognised spend
    let mut unrec_rows: Vec<(Decimal, Value)> = Vec::new();
    let mut unrec_orders: HashSet<String> = HashSet::new();
    let mut unrec_amount = Decimal::ZERO;
    for a in &allocations {
        let timeline = &a["timeline"];
        let rev = resolve_revenue_event(
            timeline,
            a["dispatchMs"].as_i64(),
            a["status"].as_str().unwrap_or(""),
        );
        if rev.recognised {
            continue;
        }
        let cost_v: Decimal = a["cost"]
            .as_str()
            .and_then(|s| s.parse().ok())
            .unwrap_or_default();
        unrec_amount += cost_v;
        if let Some(oid) = a["orderId"].as_str() {
            unrec_orders.insert(oid.to_string());
        }
        unrec_rows.push((
            cost_v,
            json!({
                "orderId": a["orderId"], "displayId": a["displayId"],
                "status": a["status"].as_str().unwrap_or(""),
                "campaignId": a["campaignId"],
                "campaignName": a["campaignName"].as_str().map(str::to_string)
                    .or_else(|| a["campaignId"].as_str().map(str::to_string)),
                "allocatedCost": number(cost_v),
                "calculatedAt": a["calcMs"].as_i64().map(iso_string),
            }),
        ));
    }
    unrec_rows.sort_by_key(|a| std::cmp::Reverse(a.0));
    let empty = consumptions.is_empty();
    let cost_kpi = if empty {
        kpi_no_data("no consumption rows")
    } else if cost.state == "unavailable" {
        json!({
            "value": number(cost.total), "state": "unavailable",
            "reason": format!(
                "{} consumption(s) missing spendDate (৳{})",
                cost.undated_rows,
                cost.undated_amount.normalize()
            ),
            "dateBasis": "spendDate only",
        })
    } else if cost.total.is_zero() {
        kpi_zero("measured zero")
    } else {
        kpi_ok_date_basis(number(cost.total), "spendDate only")
    };
    let mut data = json!({
        "cost": {
            "total": cost_kpi,
            "datedRows": cost.dated_rows,
            "undatedRows": cost.undated_rows,
            "datedAmount": number(cost.dated_amount),
            "undatedAmount": number(cost.undated_amount),
            "estimatedReference": if cost.undated_rows > 0 {
                json!({"label": "consumptions missing spendDate — reference only, not a financial period date", "excludedFromTotal": true})
            } else { Value::Null },
            "basisStatement": SPEND_DATE_BASIS_STATEMENT,
            "allocatedAtNote": ALLOCATED_AT_NOTE,
        },
        "sources": {
            "rows": sources,
            "unattributed": {"orders": un_orders, "revenue": number(un_revenue)},
            "dateBasis": DATE_BASIS_RECOGNISED,
        },
        "channels": {"rows": channels, "dateBasis": DATE_BASIS_RECOGNISED},
        "segments": {
            "newOrders": new_o, "newRevenue": number(new_r),
            "returningOrders": ret_o, "returningRevenue": number(ret_r),
            "vipOrders": vip_o, "vipRevenue": number(vip_r),
            "dateBasis": DATE_BASIS_RECOGNISED,
        },
        "unrecognisedSpend": {
            "amount": number(unrec_amount),
            "allocations": unrec_rows.len(),
            "orders": unrec_orders.len(),
            "rows": unrec_rows.into_iter().take(10).map(|(_, r)| r).collect::<Vec<_>>(),
            "note": UNRECOGNISED_SPEND_NOTE,
            "dateBasis": "calculatedAt — attribution basis, not a P&L date",
        },
        "attributionDisclosure": ATTRIBUTION_MISMATCH_STATEMENT,
    });
    if p8_enabled() {
        let Some(obj) = data.as_object_mut() else {
            return respond(data, meta(&ctx, &q, &cost));
        };
        // insert after channels — order approximate (serde_json preserve_order)
        obj.insert(
            "salesChannelTypes".to_string(),
            json!({
                "rows": group_rows(in_cohort.iter().map(|c| (c.sct.clone(), 1, c.revenue)).collect()),
                "dateBasis": DATE_BASIS_RECOGNISED,
            }),
        );
        obj.insert(
            "marketingChannels".to_string(),
            json!({
                "rows": group_rows(in_cohort.iter().map(|c| (c.mc.clone(), 1, c.revenue)).collect()),
                "dateBasis": DATE_BASIS_RECOGNISED,
            }),
        );
    }
    respond(data, meta(&ctx, &q, &cost))
}
