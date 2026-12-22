//! Customers endpoints. Node: `analytics-customers.service.ts`
//! computeCustomerMetrics/computeCohorts/rowsFrom. Revenue per order
//! = Σ lineNet (price×qty only, no add-ons, no delivery).
use axum::extract::{Extension, Query, State};
use ecomate_db::with_tenant;
use ecomate_domain::analytics::{dhaka_date_parts, iso_string};
use rust_decimal::Decimal;
use serde_json::{Value, json};
use std::collections::{HashMap, HashSet};

use super::cohort::{CohortMode, OrderRow, fetch_orders};
use super::context::{Ctx, build_meta, kpi_no_data, kpi_ok_date_basis, kpi_zero, number, resolve};
use super::dto::{ApiError, FilterQuery, HandlerResult, pagination, reject_p8, validate};
use super::handlers::{BusinessAnalyticsState, read_opts, respond, tenant_uuid};
use super::metric::{VIP_POLICY_RATIONALE, allocate_discount, customer_key, resolve_revenue_event};
use super::pnl::segment_filter;
use crate::tenant_middleware::TenantContext;

const CLR_STATEMENT: &str = "Customer Lifetime Revenue (CLR) is observed cumulative revenue over delivery-recognised orders. No predictive model exists.";
const UNATTRIBUTED_STATEMENT: &str = "Phone-less guest orders cannot be linked to a customer. Each is counted singly and never merged.";
const COHORT_INSUFFICIENT_REASON: &str = "Retention needs at least two calendar months in the window — cohorts are stated, never partial.";
const DATE_BASIS_REVENUE: &str = "Delivered transition — the P&L basis";
const DATE_BASIS_COHORT: &str = "first-ever recognised order (acquisition month)";

#[derive(Clone)]
struct Lifetime {
    key: String,
    first_at: i64,
    lifetime: i64,
    lifetime_revenue: Decimal,
    range_orders: i64,
    range_revenue: Decimal,
}

struct Metrics {
    customers_in_range: i64,
    new_customers: i64,
    returning_customers: i64,
    repeat_rate: Option<Decimal>,
    range_revenue: Decimal,
    range_orders: i64,
    cumulative_clr: Decimal,
    lifetimes: Vec<Lifetime>,
    unattributed_orders: i64,
    unattributed_revenue: Decimal,
}

fn order_revenue(o: &OrderRow) -> Decimal {
    let grosses: Vec<Decimal> = o
        .items
        .iter()
        .map(|i| i.price * Decimal::from(i.quantity))
        .collect();
    allocate_discount(&grosses, o.effective_discount())
        .iter()
        .map(|(_, net)| *net)
        .sum()
}

fn compute_metrics(orders: &[OrderRow], start: i64, end: i64) -> Metrics {
    let mut map: HashMap<String, Lifetime> = HashMap::new();
    let mut order_keys: Vec<String> = Vec::new();
    let (mut un_orders, mut un_revenue) = (0i64, Decimal::ZERO);
    for o in orders {
        let rev = resolve_revenue_event(&o.timeline, o.dispatch_delivered_at_ms, &o.status_name);
        if !rev.recognised {
            continue;
        }
        let Some(at) = rev.revenue_date_ms else {
            continue;
        };
        let revenue = order_revenue(o);
        let key = customer_key(
            o.customer_id.as_deref(),
            o.customer_phone.as_deref(),
            o.guest_phone.as_deref(),
        );
        if key == "unattributed" {
            if at >= start && at <= end {
                un_orders += 1;
                un_revenue += revenue;
            }
            continue;
        }
        let life = map.entry(key.clone()).or_insert_with(|| {
            order_keys.push(key.clone());
            Lifetime {
                key,
                first_at: at,
                lifetime: 0,
                lifetime_revenue: Decimal::ZERO,
                range_orders: 0,
                range_revenue: Decimal::ZERO,
            }
        });
        life.lifetime += 1;
        life.lifetime_revenue += revenue;
        if at < life.first_at {
            life.first_at = at;
        }
        if at >= start && at <= end {
            life.range_orders += 1;
            life.range_revenue += revenue;
        }
    }
    let lifetimes: Vec<Lifetime> = order_keys.iter().filter_map(|k| map.remove(k)).collect();
    let (mut new_c, mut returning_c, mut repeat) = (0i64, 0i64, 0i64);
    let (mut range_revenue, mut range_orders, mut clr, mut in_range) =
        (Decimal::ZERO, 0i64, Decimal::ZERO, 0i64);
    for life in &lifetimes {
        clr += life.lifetime_revenue;
        if life.lifetime >= 2 {
            repeat += 1;
        }
        if life.range_orders > 0 {
            in_range += 1;
            range_revenue += life.range_revenue;
            range_orders += life.range_orders;
            if life.first_at >= start {
                new_c += 1;
            } else {
                returning_c += 1;
            }
        }
    }
    Metrics {
        customers_in_range: in_range,
        new_customers: new_c,
        returning_customers: returning_c,
        repeat_rate: if lifetimes.is_empty() {
            None
        } else {
            Some(Decimal::from(repeat) / Decimal::from(lifetimes.len() as i64))
        },
        range_revenue,
        range_orders,
        cumulative_clr: clr,
        lifetimes,
        unattributed_orders: un_orders,
        unattributed_revenue: un_revenue,
    }
}

async fn fetch(
    state: &BusinessAnalyticsState,
    tenant_id: uuid::Uuid,
    q: &FilterQuery,
    ctx: &Ctx,
) -> Result<Vec<OrderRow>, ApiError> {
    let (start, end) = (ctx.range.start_ms, ctx.range.end_ms);
    let orders = with_tenant(&state.db, tenant_id, read_opts(), |conn| {
        let q = q.clone();
        Box::pin(async move {
            fetch_orders(
                conn,
                tenant_id,
                &q,
                CohortMode::RecognisedLifetime,
                start,
                end,
            )
            .await
        })
    })
    .await?;
    Ok(segment_filter(orders, q.customer_segment.as_deref(), start))
}

fn meta(ctx: &Ctx, q: &FilterQuery, m: &Metrics) -> Value {
    build_meta(
        ctx,
        q,
        json!({
            "unattributedOrders": m.unattributed_orders,
            "unattributedRevenue": number(m.unattributed_revenue),
        }),
        "actual",
        json!({
            "vipMinLifetimeRecognisedOrders": 5,
            "vipPolicyRationale": VIP_POLICY_RATIONALE,
        }),
        "revenue-date (Delivered); acquisition from first-ever recognised order; repeat over lifetime recognised orders",
    )
}

fn money(amount: Option<Decimal>, date_basis: &str, empty: bool, reason: Option<&str>) -> Value {
    if empty {
        return kpi_no_data("no recognised customers in range");
    }
    match amount {
        None => json!({
            "value": null, "state": "no_data",
            "reason": reason.unwrap_or("no recognised customers in range"),
            "dateBasis": date_basis,
        }),
        Some(v) if v.is_zero() => kpi_zero(reason.unwrap_or("measured zero")),
        Some(v) => kpi_ok_date_basis(number(v), date_basis),
    }
}
fn count(value: i64, empty: bool) -> Value {
    if empty {
        kpi_no_data("no recognised customers in range")
    } else if value == 0 {
        kpi_zero("measured zero")
    } else {
        kpi_ok_date_basis(json!(value), DATE_BASIS_REVENUE)
    }
}

fn validate_customers(q: &FilterQuery) -> Result<(), ApiError> {
    validate(q)?;
    reject_p8(q)?;
    if let Some(s) = &q.segment
        && !["new", "returning", "vip"].contains(&s.as_str())
    {
        return Err(ApiError::bad(
            "segment must be one of the following values: new, returning, vip",
        ));
    }
    Ok(())
}

/// GET /api/business-analytics/customers/summary
pub async fn customers_summary(
    State(state): State<BusinessAnalyticsState>,
    ctx_ext: Option<Extension<TenantContext>>,
    Query(q): Query<FilterQuery>,
) -> HandlerResult {
    validate_customers(&q)?;
    let tenant_id = tenant_uuid(&ctx_ext)?;
    let ctx = resolve(&q)?;
    let orders = fetch(&state, tenant_id, &q, &ctx).await?;
    let m = compute_metrics(&orders, ctx.range.start_ms, ctx.range.end_ms);
    let empty = m.customers_in_range == 0;
    let ratio = |num: Decimal, den: i64| {
        if den > 0 {
            Some(num / Decimal::from(den))
        } else {
            None
        }
    };
    let data = json!({
        "acquisition": {
            "newCustomers": count(m.new_customers, empty),
            "returningCustomers": count(m.returning_customers, empty),
            "totalCustomers": count(m.customers_in_range, empty),
        },
        "repeat": {
            "rate": match m.repeat_rate {
                Some(rate) if !empty => json!({
                    "value": number(rate), "state": "ok",
                    "reason": "customers with ≥2 lifetime recognised orders ÷ customers with ≥1",
                    "dateBasis": DATE_BASIS_COHORT,
                }),
                _ => json!({
                    "value": null, "state": "no_data",
                    "reason": "no recognised customers in range",
                    "dateBasis": DATE_BASIS_COHORT,
                }),
            },
        },
        "value": {
            "revenuePerCustomer": money(ratio(m.range_revenue, m.customers_in_range), DATE_BASIS_REVENUE, empty, None),
            "ordersPerCustomer": money(
                ratio(Decimal::from(m.range_orders), m.customers_in_range),
                DATE_BASIS_REVENUE, empty,
                Some("recognised orders ÷ recognised customers"),
            ),
            "averageCustomerOrderValue": money(ratio(m.range_revenue, m.range_orders), DATE_BASIS_REVENUE, empty, None),
        },
        "clr": {
            "total": money(Some(m.cumulative_clr), "observed cumulative over recognised orders", empty, None),
            "statement": CLR_STATEMENT,
        },
        "unattributed": {
            "orders": m.unattributed_orders,
            "customers": m.unattributed_orders,
            "revenue": number(m.unattributed_revenue),
            "statement": UNATTRIBUTED_STATEMENT,
        },
    });
    respond(data, meta(&ctx, &q, &m))
}

fn month_key(at_ms: i64) -> String {
    let (y, m, _) = dhaka_date_parts(at_ms);
    format!("{y}-{m:02}")
}

/// GET /api/business-analytics/customers/cohorts
pub async fn customers_cohorts(
    State(state): State<BusinessAnalyticsState>,
    ctx_ext: Option<Extension<TenantContext>>,
    Query(q): Query<FilterQuery>,
) -> HandlerResult {
    validate_customers(&q)?;
    let tenant_id = tenant_uuid(&ctx_ext)?;
    let ctx = resolve(&q)?;
    let (start, end) = (ctx.range.start_ms, ctx.range.end_ms);
    let orders = fetch(&state, tenant_id, &q, &ctx).await?;
    let m = compute_metrics(&orders, start, end);
    // window months
    let mut months = Vec::new();
    let (mut y, mut mo, _) = dhaka_date_parts(start);
    let last = month_key(end);
    loop {
        let key = format!("{y}-{mo:02}");
        months.push(key.clone());
        if key == last {
            break;
        }
        mo += 1;
        if mo > 12 {
            mo = 1;
            y += 1;
        }
    }
    if months.len() < 2 {
        let data = json!({
            "state": "insufficient_history",
            "months": months,
            "cohorts": [],
            "insufficientReason": COHORT_INSUFFICIENT_REASON,
        });
        return respond(data, meta(&ctx, &q, &m));
    }
    let mut by_acquisition: HashMap<String, Vec<&Lifetime>> = HashMap::new();
    for life in &m.lifetimes {
        by_acquisition
            .entry(month_key(life.first_at))
            .or_default()
            .push(life);
    }
    let mut active_in_month: HashMap<String, HashSet<String>> = HashMap::new();
    for o in &orders {
        let rev = resolve_revenue_event(&o.timeline, o.dispatch_delivered_at_ms, &o.status_name);
        if !rev.recognised {
            continue;
        }
        let Some(at) = rev.revenue_date_ms else {
            continue;
        };
        let key = customer_key(
            o.customer_id.as_deref(),
            o.customer_phone.as_deref(),
            o.guest_phone.as_deref(),
        );
        if key == "unattributed" {
            continue;
        }
        active_in_month
            .entry(month_key(at))
            .or_default()
            .insert(key);
    }
    let mut acquisition_months: Vec<String> = by_acquisition.keys().cloned().collect();
    acquisition_months.sort();
    let cohorts: Vec<Value> = acquisition_months
        .iter()
        .map(|acq| {
            let members = &by_acquisition[acq];
            let start_idx = months.iter().position(|x| x == acq);
            let window: &[String] = match start_idx {
                Some(i) => &months[i..],
                None => &months,
            };
            let retention: Vec<Value> = window
                .iter()
                .enumerate()
                .map(|(offset, month)| {
                    let active = active_in_month.get(month);
                    let count = members
                        .iter()
                        .filter(|member| active.is_some_and(|s| s.contains(&member.key)))
                        .count();
                    json!({
                        "month": month, "offset": offset, "active": count,
                        "rate": if members.is_empty() { Value::Null }
                            else { number(Decimal::from(count as i64) / Decimal::from(members.len() as i64)) },
                    })
                })
                .collect();
            json!({
                "acquisitionMonth": acq,
                "size": members.len(),
                "retention": retention,
                "cumulativeClr": number(members.iter().map(|x| x.lifetime_revenue).sum::<Decimal>()),
                "rangeRevenue": number(members.iter().map(|x| x.range_revenue).sum::<Decimal>()),
            })
        })
        .collect();
    let data = json!({
        "state": "ok",
        "months": months,
        "cohorts": cohorts,
        "insufficientReason": null,
    });
    respond(data, meta(&ctx, &q, &m))
}

/// GET /api/business-analytics/customers
pub async fn customers_list(
    State(state): State<BusinessAnalyticsState>,
    ctx_ext: Option<Extension<TenantContext>>,
    Query(q): Query<FilterQuery>,
) -> HandlerResult {
    validate_customers(&q)?;
    let (page, page_size) = pagination(&q)?;
    let tenant_id = tenant_uuid(&ctx_ext)?;
    let ctx = resolve(&q)?;
    let (start, end) = (ctx.range.start_ms, ctx.range.end_ms);
    // profiles from raw candidates (before segment filter in Node;
    // profileOf(raw)) — fetch unfiltered-by-segment for profiles.
    let raw = with_tenant(&state.db, tenant_id, read_opts(), |conn| {
        let q = q.clone();
        Box::pin(async move {
            fetch_orders(
                conn,
                tenant_id,
                &q,
                CohortMode::RecognisedLifetime,
                start,
                end,
            )
            .await
        })
    })
    .await?;
    let mut profiles: HashMap<String, (Option<String>, Option<String>)> = HashMap::new();
    for o in &raw {
        if let Some(cid) = &o.customer_id
            && (o.customer_name.is_some() || o.customer_profile_phone.is_some())
        {
            profiles.insert(
                format!("customer:{cid}"),
                (o.customer_name.clone(), o.customer_profile_phone.clone()),
            );
        }
    }
    let orders = segment_filter(raw, q.customer_segment.as_deref(), start);
    let m = compute_metrics(&orders, start, end);
    let mut rows: Vec<Value> = m
        .lifetimes
        .iter()
        .filter(|l| l.range_orders > 0)
        .map(|l| {
            let is_profile = l.key.starts_with("customer:");
            let profile = profiles.get(&l.key);
            let segment = if l.first_at >= start {
                "new"
            } else if l.lifetime >= 5 {
                "vip"
            } else {
                "returning"
            };
            json!({
                "key": l.key,
                "kind": if is_profile { "profile" } else { "guest" },
                "profileId": if is_profile { json!(l.key["customer:".len()..]) } else { Value::Null },
                "phone": if is_profile {
                    json!(profile.and_then(|p| p.1.clone()))
                } else if l.key.starts_with("phone:") {
                    json!(l.key["phone:".len()..])
                } else { Value::Null },
                "name": profile.and_then(|p| p.0.clone()),
                "segment": segment,
                "firstRecognisedAt": iso_string(l.first_at),
                "lifetimeOrders": l.lifetime,
                "lifetimeRevenue": number(l.lifetime_revenue),
                "rangeOrders": l.range_orders,
                "rangeRevenue": number(l.range_revenue),
                "_sort": number(l.lifetime_revenue),
            })
        })
        .filter(|r| {
            q.segment
                .as_deref()
                .is_none_or(|s| r["segment"].as_str() == Some(s))
        })
        .collect();
    rows.sort_by(|a, b| {
        b["_sort"]
            .to_string()
            .parse::<Decimal>()
            .unwrap_or_default()
            .cmp(
                &a["_sort"]
                    .to_string()
                    .parse::<Decimal>()
                    .unwrap_or_default(),
            )
    });
    for r in &mut rows {
        if let Some(obj) = r.as_object_mut() {
            obj.remove("_sort");
        }
    }
    let total = rows.len() as i64;
    let total_pages = ((total + page_size - 1) / page_size).max(1);
    let slice: Vec<Value> = rows
        .into_iter()
        .skip(((page - 1) * page_size) as usize)
        .take(page_size as usize)
        .collect();
    let data = json!({
        "rows": slice,
        "total": total,
        "page": page,
        "pageSize": page_size,
        "totalPages": total_pages,
        "unattributed": {
            "orders": m.unattributed_orders,
            "customers": m.unattributed_orders,
            "revenue": number(m.unattributed_revenue),
            "statement": UNATTRIBUTED_STATEMENT,
        },
    });
    respond(data, meta(&ctx, &q, &m))
}
