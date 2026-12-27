//! Analysis legs (wave 19): kpis, overview, intelligence,
//! profitability, funding-pnl, campaign performance, recalculate.
//! Node evidence: marketing-analysis.service.ts and the drizzle
//! repositories (kpis, campaignPerformance, dailySummaries,
//! profitability, fundingJournalEntries, intelligence, recalc).
//! Money sums are exact Decimal (SQL sum as text); only the
//! Node-pinned ratio and round2 presentation uses f64, exactly
//! where Node Math.round does. Analysis sync stays honest 501
//! (sync service leg); allocations rebuild is handlers_allocation.
use std::collections::{BTreeMap, HashMap};

use axum::Json;
use axum::extract::{Extension, Path, Query, State};
use ecomate_db::with_tenant;
use rust_decimal::Decimal;
use serde::Deserialize;
use serde_json::{Value, json};
use time::{Date, Duration, OffsetDateTime, PrimitiveDateTime, Time};

use super::dto::{ApiError, HandlerResult};
use super::handlers::{MarketingState, ro, rw, tenant, uuid};
use super::repo;
use crate::tenant_middleware::TenantContext;

type Ctx = Option<Extension<TenantContext>>;

/// fromDate/toDate/period query (Node controller @Query names).
#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AnalysisQuery {
    /// Start date YYYY-MM-DD.
    pub from_date: Option<String>,
    /// End date YYYY-MM-DD.
    pub to_date: Option<String>,
    /// Overview bucket period.
    pub period: Option<String>,
}

/// Node `range()`: to = toDate 23:59:59.999Z (else now), from =
/// fromDate 00:00Z (else to - 29 days).
pub(super) fn range(
    from_date: Option<&str>,
    to_date: Option<&str>,
) -> Result<(OffsetDateTime, OffsetDateTime), ApiError> {
    let parse = |s: &str| -> Result<Date, ApiError> {
        let f = time::format_description::parse_borrowed::<2>("[year]-[month]-[day]")
            .map_err(|_| ApiError::bad("Invalid date"))?;
        Date::parse(s, &f).map_err(|_| ApiError::bad("Invalid date"))
    };
    let to = match to_date {
        Some(s) => PrimitiveDateTime::new(
            parse(s)?,
            Time::from_hms_milli(23, 59, 59, 999).map_err(|_| ApiError::bad("Invalid date"))?,
        )
        .assume_utc(),
        None => OffsetDateTime::now_utc(),
    };
    let from = match from_date {
        Some(s) => PrimitiveDateTime::new(parse(s)?, Time::MIDNIGHT).assume_utc(),
        None => to - Duration::days(29),
    };
    Ok((from, to))
}
fn iso(t: OffsetDateTime) -> String {
    t.format(&time::format_description::well_known::Rfc3339)
        .unwrap_or_default()
}
fn range_json(from: OffsetDateTime, to: OffsetDateTime) -> Value {
    json!({"from": iso(from), "to": iso(to)})
}
/// Exact Decimal -> JSON number (never via f64).
fn num(d: Decimal) -> Value {
    serde_json::from_str(&d.normalize().to_string()).unwrap_or(json!(0))
}
fn dec(s: Option<&str>) -> Decimal {
    s.and_then(|x| x.parse::<Decimal>().ok())
        .unwrap_or(Decimal::ZERO)
}
/// Node Math.round(x*100)/100 presentation (float, Node-pinned).
fn round2(d: Decimal) -> Value {
    let f = d.to_string().parse::<f64>().unwrap_or(0.0);
    json!((f * 100.0).round() / 100.0)
}
fn ratio2(numer: Decimal, denom: Decimal) -> Value {
    if denom <= Decimal::ZERO {
        return Value::Null;
    }
    let n = numer.to_string().parse::<f64>().unwrap_or(0.0);
    let d = denom.to_string().parse::<f64>().unwrap_or(0.0);
    json!((n / d * 100.0).round() / 100.0)
}
const INSIGHT_SUM: &str = "sum(i.spend)::text AS spend, \
    sum(i.impressions)::text AS impressions, sum(i.clicks)::text AS clicks, \
    sum(i.purchases)::text AS purchases, sum(i.\"purchaseValue\")::text AS \"purchaseValue\"";
const TS: &str = "($%N::timestamptz AT TIME ZONE 'UTC')";

/// GET analysis/kpis
pub async fn kpis(
    State(s): State<MarketingState>,
    ctx: Ctx,
    Query(q): Query<AnalysisQuery>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    let (from, to) = range(q.from_date.as_deref(), q.to_date.as_deref())?;
    let out = with_tenant(&s.db, t, ro(), |conn| {
        Box::pin(async move {
            let spend: (Value,) = sqlx::query_as(sqlx::AssertSqlSafe(format!(
                "SELECT to_jsonb(x) FROM (SELECT {INSIGHT_SUM} FROM \"MarketingCampaignInsight\" i \
                 WHERE i.tenant_id=$1::uuid AND i.date >= {} AND i.date <= {}) x",
                TS.replace("%N", "2"),
                TS.replace("%N", "3")
            )))
            .bind(t)
            .bind(iso(from))
            .bind(iso(to))
            .fetch_one(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            let orders: (i64, Option<String>) = sqlx::query_as(sqlx::AssertSqlSafe(format!(
                "SELECT count(*), sum(o.total)::text FROM \"Order\" o \
                 JOIN \"OrderAttribution\" oa ON oa.tenant_id=$1::uuid AND oa.\"orderId\"=o.id \
                 WHERE o.tenant_id=$1::uuid AND oa.\"attributedAt\" >= {} AND oa.\"attributedAt\" <= {}",
                TS.replace("%N", "2"),
                TS.replace("%N", "3")
            )))
            .bind(t)
            .bind(iso(from))
            .bind(iso(to))
            .fetch_one(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            let alloc: (Option<String>,) = sqlx::query_as(sqlx::AssertSqlSafe(format!(
                "SELECT sum(a.\"allocatedCost\")::text FROM \"MarketingCostAllocation\" a \
                 WHERE a.tenant_id=$1::uuid AND a.\"calculatedAt\" >= {} AND a.\"calculatedAt\" <= {}",
                TS.replace("%N", "2"),
                TS.replace("%N", "3")
            )))
            .bind(t)
            .bind(iso(from))
            .bind(iso(to))
            .fetch_one(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            Ok::<_, ApiError>((spend.0, orders, alloc.0))
        })
    })
    .await?;
    let (sp, (order_count, revenue), cost) = out;
    let g = |k: &str| dec(sp.get(k).and_then(Value::as_str));
    let spend = g("spend");
    let purchases = g("purchases");
    let purchase_value = g("purchaseValue");
    let revenue = dec(revenue.as_deref());
    let cost = dec(cost.as_deref());
    Ok(Json(json!({
        "range": range_json(from, to),
        "platform": {
            "spend": num(spend), "impressions": num(g("impressions")),
            "clicks": num(g("clicks")), "purchases": num(purchases),
            "purchaseValue": num(purchase_value),
            "roas": ratio2(purchase_value, spend),
            "aov": ratio2(purchase_value, purchases),
        },
        "store": {
            "orders": order_count, "revenue": num(revenue),
            "marketingCost": num(cost),
            "grossProfit": round2(revenue - cost),
            "roas": ratio2(revenue, cost),
            "aov": ratio2(revenue, Decimal::from(order_count)),
        },
    })))
}

/// GET analysis/campaigns/{id}/performance
pub async fn campaign_performance(
    State(s): State<MarketingState>,
    ctx: Ctx,
    Path(id): Path<String>,
    Query(q): Query<AnalysisQuery>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    let cid = uuid(&id)?;
    let (from, to) = range(q.from_date.as_deref(), q.to_date.as_deref())?;
    let out = with_tenant(&s.db, t, ro(), |conn| {
        Box::pin(async move {
            let campaign: Option<(Value,)> = sqlx::query_as(
                "SELECT jsonb_build_object('id', c.id, 'name', c.name, 'status', c.status) \
                 FROM \"MarketingCampaign\" c WHERE c.tenant_id=$1::uuid AND c.id::text=$2 LIMIT 1",
            )
            .bind(t)
            .bind(cid.to_string())
            .fetch_optional(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            let Some(campaign) = campaign else {
                return Ok::<_, ApiError>(None);
            };
            let insights: (Value,) = sqlx::query_as(sqlx::AssertSqlSafe(format!(
                "SELECT to_jsonb(x) FROM (SELECT {INSIGHT_SUM} FROM \"MarketingCampaignInsight\" i \
                 WHERE i.tenant_id=$1::uuid AND i.\"campaignId\"::text=$2 \
                 AND i.date >= {} AND i.date <= {}) x",
                TS.replace("%N", "3"),
                TS.replace("%N", "4")
            )))
            .bind(t)
            .bind(cid.to_string())
            .bind(iso(from))
            .bind(iso(to))
            .fetch_one(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            let cons: (Option<String>,) = sqlx::query_as(sqlx::AssertSqlSafe(format!(
                "SELECT sum(mc.\"calculatedCost\")::text FROM \"MarketingConsumption\" mc \
                 WHERE mc.tenant_id=$1::uuid AND mc.\"campaignId\"::text=$2 \
                 AND mc.\"spendDate\" >= {} AND mc.\"spendDate\" <= {}",
                TS.replace("%N", "3"),
                TS.replace("%N", "4")
            )))
            .bind(t)
            .bind(cid.to_string())
            .bind(iso(from))
            .bind(iso(to))
            .fetch_one(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            let orders: (i64, Option<String>) = sqlx::query_as(sqlx::AssertSqlSafe(format!(
                "SELECT count(*), sum(o.total)::text FROM \"Order\" o \
                 JOIN \"OrderAttribution\" oa ON oa.tenant_id=$1::uuid \
                   AND oa.\"orderId\"=o.id AND oa.\"campaignId\"::text=$2 \
                 WHERE o.tenant_id=$1::uuid AND o.\"createdAt\" >= {} AND o.\"createdAt\" <= {}",
                TS.replace("%N", "3"),
                TS.replace("%N", "4")
            )))
            .bind(t)
            .bind(cid.to_string())
            .bind(iso(from))
            .bind(iso(to))
            .fetch_one(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            Ok(Some((campaign.0, insights.0, cons.0, orders)))
        })
    })
    .await?
    .ok_or_else(|| ApiError::not_found_msg("Campaign not found"))?;
    let (campaign, sp, spend_cost, (orders, revenue)) = out;
    let g = |k: &str| dec(sp.get(k).and_then(Value::as_str));
    let spend = g("spend");
    let spend_cost = dec(spend_cost.as_deref());
    let revenue = dec(revenue.as_deref());
    let verdict = if orders >= 5 {
        let profit = revenue - spend_cost;
        let margin = if revenue > Decimal::ZERO {
            profit / revenue
        } else {
            Decimal::ZERO
        };
        if profit > Decimal::ZERO && margin > dec(Some("0.1")) {
            "profitable"
        } else if profit > Decimal::ZERO || margin >= dec(Some("-0.1")) {
            "near_break_even"
        } else {
            "loss_making"
        }
    } else {
        "insufficient_data"
    };
    Ok(Json(json!({
        "campaign": campaign, "verdict": verdict,
        "platform": {
            "spend": num(spend), "impressions": num(g("impressions")),
            "clicks": num(g("clicks")), "purchases": num(g("purchases")),
            "purchaseValue": num(g("purchaseValue")),
            "roas": ratio2(g("purchaseValue"), spend),
        },
        "store": {
            "orders": orders, "revenue": round2(revenue),
            "marketingCost": round2(spend_cost),
            "profit": round2(revenue - spend_cost),
            "roas": ratio2(revenue, spend_cost),
            "aov": ratio2(revenue, Decimal::from(orders)),
        },
    })))
}

/// One daily-summary row (overview/intelligence inputs).
#[derive(Debug, Clone)]
pub(super) struct DayRow {
    /// YYYY-MM-DD.
    pub date: String,
    /// Spend.
    pub spend: Decimal,
    /// Revenue.
    pub revenue: Decimal,
    /// Marketing cost.
    pub cost: Decimal,
    /// Profit.
    pub profit: Decimal,
    /// Orders.
    pub orders: i64,
}
fn seg(rows: &[DayRow], from: &str, to: &str) -> Value {
    let (mut spend, mut revenue, mut cost, mut orders) =
        (Decimal::ZERO, Decimal::ZERO, Decimal::ZERO, 0i64);
    for r in rows
        .iter()
        .filter(|r| r.date.as_str() >= from && r.date.as_str() <= to)
    {
        spend += r.spend;
        revenue += r.revenue;
        cost += r.cost;
        orders += r.orders;
    }
    json!({
        "spend": round2(spend), "revenue": round2(revenue),
        "marketingCost": round2(cost), "profit": round2(revenue - cost),
        "orders": orders, "roas": ratio2(revenue, spend),
    })
}
fn delta(cur: &Value, prev: &Value, key: &str) -> Value {
    let c = cur[key].as_f64().unwrap_or(0.0);
    let p = prev[key].as_f64().unwrap_or(0.0);
    if p == 0.0 {
        Value::Null
    } else {
        json!(((c - p) / p.abs() * 100.0).round() / 100.0)
    }
}
/// Node bucketSeries (day/week/month/quarter/year labels+bounds).
pub(super) fn bucket_series(rows: &[DayRow], period: &str) -> Vec<Value> {
    if period == "day" {
        return rows
            .iter()
            .map(|r| {
                json!({"date": r.date, "spend": num(r.spend),
                    "revenue": num(r.revenue), "marketingCost": num(r.cost),
                    "profit": num(r.profit), "label": r.date,
                    "start": r.date, "end": r.date})
            })
            .collect();
    }
    let mut out: Vec<Value> = vec![];
    let mut cur: Option<(String, String, String, Decimal, Decimal, Decimal, Decimal)> = None;
    let flush = |cur: &Option<(String, String, String, Decimal, Decimal, Decimal, Decimal)>,
                 out: &mut Vec<Value>| {
        if let Some((label, start, end, spend, revenue, cost, profit)) = cur {
            out.push(json!({"date": start, "spend": round2(*spend),
                "revenue": round2(*revenue), "marketingCost": round2(*cost),
                "profit": round2(*profit), "label": label,
                "start": start, "end": end}));
        }
    };
    for r in rows {
        let (label, start, end) = bucket_bounds(&r.date, period);
        match &mut cur {
            Some(c) if c.0 == label => {
                c.3 += r.spend;
                c.4 += r.revenue;
                c.5 += r.cost;
                c.6 += r.profit;
            }
            _ => {
                flush(&cur, &mut out);
                cur = Some((label, start, end, r.spend, r.revenue, r.cost, r.profit));
            }
        }
    }
    flush(&cur, &mut out);
    out
}
fn parse_day(s: &str) -> Date {
    let f = time::format_description::parse_borrowed::<2>("[year]-[month]-[day]")
        .unwrap_or_else(|_| vec![]);
    Date::parse(s, &f)
        .unwrap_or(Date::from_calendar_date(1970, time::Month::January, 1).unwrap_or(Date::MIN))
}
fn fmt_day(d: Date) -> String {
    format!("{:04}-{:02}-{:02}", d.year(), u8::from(d.month()), d.day())
}
fn bucket_bounds(date: &str, period: &str) -> (String, String, String) {
    let d = parse_day(date);
    let (y, m) = (d.year(), u8::from(d.month()));
    match period {
        "week" => {
            let dow = d.weekday().number_from_monday() as i64;
            let start = d - Duration::days(dow - 1);
            let end = start + Duration::days(6);
            // ISO week number (Node isoWeek).
            let thursday = start + Duration::days(3);
            let jan1 = Date::from_calendar_date(thursday.year(), time::Month::January, 1)
                .unwrap_or(thursday);
            let week = ((thursday - jan1).whole_days() / 7) + 1;
            (
                format!("{}-W{:02}", thursday.year(), week),
                fmt_day(start),
                fmt_day(end),
            )
        }
        "month" => {
            let start = Date::from_calendar_date(y, d.month(), 1).unwrap_or(d);
            let next = if m == 12 {
                Date::from_calendar_date(y + 1, time::Month::January, 1).unwrap_or(d)
            } else {
                Date::from_calendar_date(y, time::Month::try_from(m + 1).unwrap_or(d.month()), 1)
                    .unwrap_or(d)
            };
            (
                format!("{y}-{m:02}"),
                fmt_day(start),
                fmt_day(next - Duration::days(1)),
            )
        }
        "quarter" => {
            let q = (m - 1) / 3;
            let start_m = q * 3 + 1;
            let start =
                Date::from_calendar_date(y, time::Month::try_from(start_m).unwrap_or(d.month()), 1)
                    .unwrap_or(d);
            let end_m = start_m + 2;
            let next = if end_m == 12 {
                Date::from_calendar_date(y + 1, time::Month::January, 1).unwrap_or(d)
            } else {
                Date::from_calendar_date(
                    y,
                    time::Month::try_from(end_m + 1).unwrap_or(d.month()),
                    1,
                )
                .unwrap_or(d)
            };
            (
                format!("{y}-Q{}", q + 1),
                fmt_day(start),
                fmt_day(next - Duration::days(1)),
            )
        }
        "year" => (format!("{y}"), format!("{y}-01-01"), format!("{y}-12-31")),
        _ => (date.into(), date.into(), date.into()),
    }
}

/// GET analysis/overview
#[allow(clippy::type_complexity)]
pub async fn overview(
    State(s): State<MarketingState>,
    ctx: Ctx,
    Query(q): Query<AnalysisQuery>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    let period = q.period.as_deref().unwrap_or("day");
    let periods = ["day", "week", "month", "quarter", "year"];
    if !periods.contains(&period) {
        return Err(ApiError::bad(format!(
            "Invalid period '{period}'. Expected one of: {}",
            periods.join(", ")
        )));
    }
    let (from, to) = range(q.from_date.as_deref(), q.to_date.as_deref())?;
    let length = to - from;
    let prev_to = from;
    let prev_from = prev_to - length;
    let rows = with_tenant(&s.db, t, ro(), |conn| {
        Box::pin(async move {
            let rows: Vec<(
                String,
                Option<String>,
                Option<String>,
                Option<String>,
                Option<String>,
                i64,
            )> = sqlx::query_as(sqlx::AssertSqlSafe(format!(
                "SELECT s.date::text, s.spend::text, s.revenue::text, \
                     s.\"marketingCost\"::text, s.profit::text, s.orders \
                     FROM \"MarketingDailySummary\" s \
                     WHERE s.tenant_id=$1::uuid AND s.date >= {} AND s.date <= {} \
                     ORDER BY s.date ASC, s.\"adAccountId\" ASC",
                TS.replace("%N", "2"),
                TS.replace("%N", "3")
            )))
            .bind(t)
            .bind(iso(prev_from))
            .bind(iso(to))
            .fetch_all(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            Ok::<_, ApiError>(
                rows.into_iter()
                    .map(|r| DayRow {
                        date: r.0.chars().take(10).collect(),
                        spend: dec(r.1.as_deref()),
                        revenue: dec(r.2.as_deref()),
                        cost: dec(r.3.as_deref()),
                        profit: dec(r.4.as_deref()),
                        orders: r.5,
                    })
                    .collect::<Vec<_>>(),
            )
        })
    })
    .await?;
    // Node seg compares row dates (midnight) to from/to instants;
    // date-string bounds are the same partition for date rows.
    let current = seg(&rows, &fmt_day(from.date()), &fmt_day(to.date()));
    let previous = seg(&rows, &fmt_day(prev_from.date()), &fmt_day(prev_to.date()));
    Ok(Json(json!({
        "current": current, "previous": previous,
        "deltas": {
            "spend": delta(&current, &previous, "spend"),
            "revenue": delta(&current, &previous, "revenue"),
            "profit": delta(&current, &previous, "profit"),
            "orders": delta(&current, &previous, "orders"),
        },
        "series": bucket_series(&rows, period),
        "period": period, "granularity": period,
    })))
}

/// GET analysis/profitability
pub async fn profitability(
    State(s): State<MarketingState>,
    ctx: Ctx,
    Query(q): Query<AnalysisQuery>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    let (from, to) = range(q.from_date.as_deref(), q.to_date.as_deref())?;
    let out = with_tenant(&s.db, t, ro(), |conn| {
        Box::pin(async move {
            let orders: (i64, Option<String>) = sqlx::query_as(sqlx::AssertSqlSafe(format!(
                "SELECT count(*), sum(o.total)::text FROM \"Order\" o \
                 WHERE o.tenant_id=$1::uuid AND o.\"createdAt\" >= {} AND o.\"createdAt\" <= {} \
                 AND EXISTS (SELECT 1 FROM \"OrderAttribution\" oa \
                   WHERE oa.tenant_id=$1::uuid AND oa.\"orderId\"=o.id)",
                TS.replace("%N", "2"),
                TS.replace("%N", "3")
            )))
            .bind(t)
            .bind(iso(from))
            .bind(iso(to))
            .fetch_one(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            let cost: (Option<String>,) = sqlx::query_as(sqlx::AssertSqlSafe(format!(
                "SELECT sum(a.\"allocatedCost\")::text FROM \"MarketingCostAllocation\" a \
                 WHERE a.tenant_id=$1::uuid AND a.\"calculatedAt\" >= {} AND a.\"calculatedAt\" <= {}",
                TS.replace("%N", "2"),
                TS.replace("%N", "3")
            )))
            .bind(t)
            .bind(iso(from))
            .bind(iso(to))
            .fetch_one(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            let spend: (Option<String>, Option<String>, Option<String>) =
                sqlx::query_as(sqlx::AssertSqlSafe(format!(
                    "SELECT sum(i.spend)::text, sum(i.purchases)::text, \
                     sum(i.\"purchaseValue\")::text FROM \"MarketingCampaignInsight\" i \
                     WHERE i.tenant_id=$1::uuid AND i.date >= {} AND i.date <= {}",
                    TS.replace("%N", "2"),
                    TS.replace("%N", "3")
                )))
                .bind(t)
                .bind(iso(from))
                .bind(iso(to))
                .fetch_one(&mut *conn)
                .await
                .map_err(repo::db_err)?;
            Ok::<_, ApiError>((orders, cost.0, spend))
        })
    })
    .await?;
    let ((orders, revenue), cost, (spend, purchases, purchase_value)) = out;
    let revenue = dec(revenue.as_deref());
    let cost = dec(cost.as_deref());
    let margin = if revenue > Decimal::ZERO {
        let f = ((revenue - cost) / revenue)
            .to_string()
            .parse::<f64>()
            .unwrap_or(0.0);
        json!((f * 10000.0).round() / 100.0)
    } else {
        Value::Null
    };
    Ok(Json(json!({
        "range": range_json(from, to),
        "storeRevenue": round2(revenue), "marketingCost": round2(cost),
        "grossProfit": round2(revenue - cost), "grossMargin": margin,
        "platformSpend": round2(dec(spend.as_deref())),
        "platformOrders": num(dec(purchases.as_deref())),
        "platformPurchaseValue": round2(dec(purchase_value.as_deref())),
        "attributedOrders": orders,
    })))
}

/// GET analysis/funding-pnl
pub async fn funding_pnl(
    State(s): State<MarketingState>,
    ctx: Ctx,
    Query(q): Query<AnalysisQuery>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    let (from, to) = range(q.from_date.as_deref(), q.to_date.as_deref())?;
    let rows = with_tenant(&s.db, t, ro(), |conn| {
        Box::pin(async move {
            let rows: Vec<(Value,)> = sqlx::query_as(sqlx::AssertSqlSafe(format!(
                "SELECT jsonb_build_object('id', je.id, 'entryNo', je.\"entryNo\", \
                 'entryDate', (je.\"entryDate\" AT TIME ZONE 'UTC'), \
                 'description', je.description, 'totalDebit', je.\"totalDebit\"::text) \
                 FROM \"JournalEntry\" je WHERE je.tenant_id=$1::uuid \
                 AND starts_with(je.\"referenceNo\", 'FUND-') \
                 AND je.\"entryDate\" >= {} AND je.\"entryDate\" <= {} \
                 ORDER BY je.\"entryDate\" ASC, je.id ASC",
                TS.replace("%N", "2"),
                TS.replace("%N", "3")
            )))
            .bind(t)
            .bind(iso(from))
            .bind(iso(to))
            .fetch_all(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            Ok::<_, ApiError>(rows.into_iter().map(|r| r.0).collect::<Vec<_>>())
        })
    })
    .await?;
    let mut total = Decimal::ZERO;
    let entries: Vec<Value> = rows
        .into_iter()
        .map(|mut e| {
            let d = dec(e.get("totalDebit").and_then(Value::as_str));
            total += d;
            e["totalDebit"] = num(d);
            e
        })
        .collect();
    Ok(Json(json!({"entries": entries, "total": num(total)})))
}

/// GET analysis/intelligence
#[allow(clippy::type_complexity)]
pub async fn intelligence(
    State(s): State<MarketingState>,
    ctx: Ctx,
    Query(q): Query<AnalysisQuery>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    let (from, to) = range(q.from_date.as_deref(), q.to_date.as_deref())?;
    let out = with_tenant(&s.db, t, ro(), |conn| {
        Box::pin(async move {
            // (method, confidence, orderId, orderDay, orderTotal)
            let attrs: Vec<(String, Option<f64>, String, String, Option<String>)> =
                sqlx::query_as(sqlx::AssertSqlSafe(format!(
                    "SELECT oa.method::text, oa.confidence, oa.\"orderId\"::text, \
                     to_char(o.\"createdAt\" AT TIME ZONE 'UTC', 'YYYY-MM-DD'), o.total::text \
                     FROM \"OrderAttribution\" oa JOIN \"Order\" o \
                       ON o.tenant_id=$1::uuid AND o.id=oa.\"orderId\" \
                     WHERE oa.tenant_id=$1::uuid AND o.\"createdAt\" >= {} AND o.\"createdAt\" <= {} \
                     ORDER BY oa.id ASC",
                    TS.replace("%N", "2"),
                    TS.replace("%N", "3")
                )))
                .bind(t)
                .bind(iso(from))
                .bind(iso(to))
                .fetch_all(&mut *conn)
                .await
                .map_err(repo::db_err)?;
            let order_ids: Vec<String> = {
                let mut v: Vec<String> = attrs.iter().map(|a| a.2.clone()).collect();
                v.sort();
                v.dedup();
                v
            };
            // (orderId, itemId, quantity, price, productId, productName)
            let items: Vec<(String, String, i64, Option<String>, Option<String>, Option<String>)> =
                if order_ids.is_empty() {
                    vec![]
                } else {
                    sqlx::query_as(
                        "SELECT oi.\"orderId\"::text, oi.id::text, oi.quantity, oi.price::text, \
                         p.id::text, p.name FROM \"OrderItem\" oi \
                         LEFT JOIN \"Product\" p ON p.tenant_id=$1::uuid AND p.id=oi.\"productId\" \
                         WHERE oi.tenant_id=$1::uuid AND oi.\"orderId\"::text = ANY($2) \
                         ORDER BY oi.\"orderId\" ASC, oi.id ASC",
                    )
                    .bind(t)
                    .bind(&order_ids)
                    .fetch_all(&mut *conn)
                    .await
                    .map_err(repo::db_err)?
                };
            // (allocationId, day, allocatedCost)
            let allocs: Vec<(String, String, Option<String>)> = sqlx::query_as(sqlx::AssertSqlSafe(format!(
                "SELECT a.id::text, to_char(a.\"calculatedAt\" AT TIME ZONE 'UTC', 'YYYY-MM-DD'), \
                 a.\"allocatedCost\"::text FROM \"MarketingCostAllocation\" a \
                 WHERE a.tenant_id=$1::uuid AND a.\"calculatedAt\" >= {} AND a.\"calculatedAt\" <= {} \
                 ORDER BY a.id ASC",
                TS.replace("%N", "2"),
                TS.replace("%N", "3")
            )))
            .bind(t)
            .bind(iso(from))
            .bind(iso(to))
            .fetch_all(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            let alloc_ids: Vec<String> = allocs.iter().map(|a| a.0.clone()).collect();
            let costs: Vec<(String, Option<String>)> = if alloc_ids.is_empty() {
                vec![]
            } else {
                sqlx::query_as(
                    "SELECT pc.\"orderItemId\"::text, pc.\"marketingCost\"::text \
                     FROM \"ProductMarketingCost\" pc \
                     WHERE pc.tenant_id=$1::uuid AND pc.\"allocationId\"::text = ANY($2) \
                     ORDER BY pc.\"allocationId\" ASC, pc.id ASC",
                )
                .bind(t)
                .bind(&alloc_ids)
                .fetch_all(&mut *conn)
                .await
                .map_err(repo::db_err)?
            };
            let purchases: (Option<String>,) = sqlx::query_as(sqlx::AssertSqlSafe(format!(
                "SELECT sum(s.purchases)::text FROM \"MarketingDailySummary\" s \
                 WHERE s.tenant_id=$1::uuid AND s.date >= {} AND s.date <= {}",
                TS.replace("%N", "2"),
                TS.replace("%N", "3")
            )))
            .bind(t)
            .bind(iso(from))
            .bind(iso(to))
            .fetch_one(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            Ok::<_, ApiError>((attrs, items, allocs, costs, purchases.0))
        })
    })
    .await?;
    let (attrs, items, allocs, costs, purchases) = out;
    // Day list start..=to (Node).
    let mut days: Vec<String> = vec![];
    let mut d = from.date();
    while d <= to.date() {
        days.push(fmt_day(d));
        d += Duration::days(1);
    }
    let mut cost_by_day: HashMap<String, Decimal> = HashMap::new();
    let mut marketing_cost = Decimal::ZERO;
    for (_, day, cost) in &allocs {
        let c = dec(cost.as_deref());
        marketing_cost += c;
        *cost_by_day.entry(day.clone()).or_default() += c;
    }
    let mut cost_by_item: HashMap<String, Decimal> = HashMap::new();
    for (item, cost) in &costs {
        *cost_by_item.entry(item.clone()).or_default() += dec(cost.as_deref());
    }
    let mut items_by_order: HashMap<String, Vec<_>> = HashMap::new();
    for it in items {
        items_by_order.entry(it.0.clone()).or_default().push(it);
    }
    let mut revenue_by_day: HashMap<String, Decimal> = HashMap::new();
    let mut products: HashMap<String, (String, Decimal, Decimal, HashMap<String, Decimal>)> =
        HashMap::new();
    let mut by_method: BTreeMap<String, i64> = BTreeMap::new();
    let mut confidence_sum = 0f64;
    let mut order_revenue = Decimal::ZERO;
    for (method, confidence, order_id, day, total) in &attrs {
        *by_method.entry(method.clone()).or_default() += 1;
        confidence_sum += confidence.unwrap_or(0.0);
        let total = dec(total.as_deref());
        order_revenue += total;
        *revenue_by_day.entry(day.clone()).or_default() += total;
        if let Some(order_items) = items_by_order.get(order_id) {
            for (_, item_id, qty, price, product_id, product_name) in order_items {
                let (Some(pid), Some(pname)) = (product_id, product_name) else {
                    continue;
                };
                let item_revenue = dec(price.as_deref()) * Decimal::from(*qty);
                let item_cost = cost_by_item.get(item_id).copied().unwrap_or_default();
                let p = products.entry(pid.clone()).or_insert_with(|| {
                    (pname.clone(), Decimal::ZERO, Decimal::ZERO, HashMap::new())
                });
                p.1 += item_revenue;
                p.2 += item_cost;
                *p.3.entry(day.clone()).or_default() += item_revenue - item_cost;
            }
        }
    }
    let orders = attrs.len() as i64;
    let purchase_count = dec(purchases.as_deref());
    let trend_days: Vec<String> = days.iter().rev().take(7).rev().cloned().collect();
    let cost_trend: Vec<Value> = days
        .iter()
        .map(|day| json!({"date": day, "cost": round2(cost_by_day.get(day).copied().unwrap_or_default())}))
        .collect();
    let roas_trend: Vec<Value> = days
        .iter()
        .map(|day| {
            let cost = cost_by_day.get(day).copied().unwrap_or_default();
            let revenue = revenue_by_day.get(day).copied().unwrap_or_default();
            json!({"date": day, "cost": round2(cost), "revenue": round2(revenue),
                   "roas": ratio2(revenue, cost)})
        })
        .collect();
    let roi_timeline: Vec<Value> = days
        .iter()
        .map(|day| {
            let cost = cost_by_day.get(day).copied().unwrap_or_default();
            let revenue = revenue_by_day.get(day).copied().unwrap_or_default();
            json!({"date": day, "cost": round2(cost), "revenue": round2(revenue),
                   "roi": ratio2(revenue - cost, cost)})
        })
        .collect();
    let mut product_trend: Vec<(Decimal, Value)> = products
        .into_iter()
        .map(|(pid, (name, revenue, cost, day_profit))| {
            (
                revenue - cost,
                json!({"productId": pid, "productName": name,
                    "profit": round2(revenue - cost), "cost": round2(cost),
                    "revenue": round2(revenue), "roas": ratio2(revenue, cost),
                    "trend": trend_days.iter()
                        .map(|day| round2(day_profit.get(day).copied().unwrap_or_default()))
                        .collect::<Vec<_>>() }),
            )
        })
        .collect();
    product_trend.sort_by_key(|x| std::cmp::Reverse(x.0));
    let product_trend: Vec<Value> = product_trend.into_iter().take(10).map(|x| x.1).collect();
    let cac = ratio2(marketing_cost, Decimal::from(orders));
    let cpp = ratio2(marketing_cost, purchase_count);
    let avg_order = ratio2(order_revenue, Decimal::from(orders));
    let gross_margin = if order_revenue > Decimal::ZERO {
        round2((order_revenue - marketing_cost) / order_revenue)
    } else {
        Value::Null
    };
    let break_even = match (avg_order.as_f64(), gross_margin.as_f64()) {
        (Some(a), Some(m)) if m > 0.0 => json!((a * m * 100.0).round() / 100.0),
        _ => Value::Null,
    };
    let avg_confidence = if orders > 0 {
        (confidence_sum / orders as f64).round() as i64
    } else {
        0
    };
    let profit = order_revenue - marketing_cost;
    let roas = ratio2(order_revenue, marketing_cost);
    let money = |d: Decimal| format!("৳{:.2}", round2(d).as_f64().unwrap_or(0.0));
    let text = format!(
        "{} revenue from {} attributed orders at {}% confidence; cost {} → profit {} (ROAS {})",
        money(order_revenue),
        orders,
        avg_confidence,
        money(marketing_cost),
        money(profit),
        roas.as_f64()
            .map(|r| format!("{r:.2}x"))
            .unwrap_or_else(|| "N/A".into())
    );
    Ok(Json(json!({
        "range": range_json(from, to),
        "costTrend": cost_trend, "roasTrend": roas_trend,
        "productProfitTrend": product_trend,
        "cac": cac, "cpp": cpp, "breakEvenCpa": break_even,
        "grossMargin": gross_margin, "roiTimeline": roi_timeline,
        "attributionConfidence": {"avg": avg_confidence, "byMethod": by_method},
        "explainProfit": {
            "revenue": round2(order_revenue), "orders": orders,
            "confidence": avg_confidence, "cost": round2(marketing_cost),
            "profit": round2(profit), "roas": roas, "text": text,
        },
    })))
}

/// POST analysis/summaries/recalculate — delete+rebuild daily
/// summaries in one tx (Node recalculateSummaries semantics:
/// insights by date, attributions/allocations by UTC day, revenue/
/// orders day totals shared by every account row that day).
#[allow(clippy::type_complexity)]
pub async fn recalculate(
    State(s): State<MarketingState>,
    ctx: Ctx,
    Query(q): Query<AnalysisQuery>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    let (from, to) = range(q.from_date.as_deref(), q.to_date.as_deref())?;
    let start = from.date();
    let end = to.date();
    let end_exclusive = end + Duration::days(1);
    let rebuilt = with_tenant(&s.db, t, rw(), |conn| {
        Box::pin(async move {
            let campaigns: Vec<(String, Option<String>)> = sqlx::query_as(
                "SELECT id::text, \"adAccountId\"::text FROM \"MarketingCampaign\" \
                 WHERE tenant_id=$1::uuid",
            )
            .bind(t)
            .fetch_all(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            let account_by_campaign: HashMap<String, String> = campaigns
                .into_iter()
                .filter_map(|(id, acc)| acc.map(|a| (id, a)))
                .collect();
            // (campaignId, date, spend, purchases, purchaseValue)
            let insights: Vec<(String, String, Option<String>, Option<String>, Option<String>)> =
                sqlx::query_as(
                    "SELECT i.\"campaignId\"::text, i.date::text, sum(i.spend)::text, \
                     sum(i.purchases)::text, sum(i.\"purchaseValue\")::text \
                     FROM \"MarketingCampaignInsight\" i WHERE i.tenant_id=$1::uuid \
                     AND i.date >= $2::date AND i.date <= $3::date \
                     GROUP BY i.\"campaignId\", i.date",
                )
                .bind(t)
                .bind(fmt_day(start))
                .bind(fmt_day(end))
                .fetch_all(&mut *conn)
                .await
                .map_err(repo::db_err)?;
            // (day, orderTotal) for attributions with campaignId.
            let attributions: Vec<(String, Option<String>)> = sqlx::query_as(sqlx::AssertSqlSafe(format!(
                "SELECT to_char(o.\"createdAt\" AT TIME ZONE 'UTC', 'YYYY-MM-DD'), o.total::text \
                 FROM \"OrderAttribution\" oa JOIN \"Order\" o \
                   ON o.tenant_id=$1::uuid AND o.id=oa.\"orderId\" \
                 WHERE oa.tenant_id=$1::uuid AND oa.\"campaignId\" IS NOT NULL \
                 AND o.\"createdAt\" >= {} AND o.\"createdAt\" < {}",
                TS.replace("%N", "2"),
                TS.replace("%N", "3")
            )))
            .bind(t)
            .bind(format!("{}T00:00:00Z", fmt_day(start)))
            .bind(format!("{}T00:00:00Z", fmt_day(end_exclusive)))
            .fetch_all(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            // (campaignId, day, allocatedCost)
            let allocations: Vec<(Option<String>, String, Option<String>)> =
                sqlx::query_as(sqlx::AssertSqlSafe(format!(
                    "SELECT a.\"campaignId\"::text, \
                     to_char(a.\"calculatedAt\" AT TIME ZONE 'UTC', 'YYYY-MM-DD'), \
                     a.\"allocatedCost\"::text FROM \"MarketingCostAllocation\" a \
                     WHERE a.tenant_id=$1::uuid AND a.\"calculatedAt\" >= {} \
                     AND a.\"calculatedAt\" < {}",
                    TS.replace("%N", "2"),
                    TS.replace("%N", "3")
                )))
                .bind(t)
                .bind(format!("{}T00:00:00Z", fmt_day(start)))
                .bind(format!("{}T00:00:00Z", fmt_day(end_exclusive)))
                .fetch_all(&mut *conn)
                .await
                .map_err(repo::db_err)?;

            // day -> account -> (spend, purchases, purchaseValue)
            let mut by_day: BTreeMap<String, BTreeMap<String, (Decimal, i64, Decimal)>> =
                BTreeMap::new();
            for (campaign_id, date, spend, purchases, purchase_value) in insights {
                let Some(account) = account_by_campaign.get(&campaign_id) else {
                    continue;
                };
                let day: String = date.chars().take(10).collect();
                let e = by_day
                    .entry(day)
                    .or_default()
                    .entry(account.clone())
                    .or_insert((Decimal::ZERO, 0, Decimal::ZERO));
                e.0 += dec(spend.as_deref());
                e.1 += dec(purchases.as_deref())
                    .to_string()
                    .parse::<f64>()
                    .unwrap_or(0.0) as i64;
                e.2 += dec(purchase_value.as_deref());
            }
            let mut revenue_by_day: HashMap<String, (i64, Decimal)> = HashMap::new();
            for (day, total) in attributions {
                let e = revenue_by_day.entry(day).or_insert((0, Decimal::ZERO));
                e.0 += 1;
                e.1 += dec(total.as_deref());
            }
            let mut cost_by_day_account: HashMap<(String, String), Decimal> = HashMap::new();
            for (campaign_id, day, cost) in allocations {
                let Some(account) = campaign_id
                    .as_ref()
                    .and_then(|c| account_by_campaign.get(c))
                else {
                    continue;
                };
                *cost_by_day_account
                    .entry((day, account.clone()))
                    .or_default() += dec(cost.as_deref());
            }
            // Reads done before delete; delete+insert one tx (Node).
            sqlx::query(
                "DELETE FROM \"MarketingDailySummary\" WHERE tenant_id=$1::uuid \
                 AND date >= $2::date AND date <= $3::date",
            )
            .bind(t)
            .bind(fmt_day(start))
            .bind(fmt_day(end))
            .execute(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            let mut rebuilt = 0i64;
            let mut day = start;
            while day <= end {
                let key = fmt_day(day);
                if let Some(by_account) = by_day.get(&key) {
                    let (orders, revenue) = revenue_by_day
                        .get(&key)
                        .copied()
                        .unwrap_or((0, Decimal::ZERO));
                    for (account, (spend, purchases, purchase_value)) in by_account {
                        let cost = cost_by_day_account
                            .get(&(key.clone(), account.clone()))
                            .copied()
                            .unwrap_or_default();
                        let roas = if *spend > Decimal::ZERO {
                            Some(round2(revenue / *spend).to_string())
                        } else {
                            None
                        };
                        sqlx::query(
                            "INSERT INTO \"MarketingDailySummary\" \
                             (tenant_id, id, \"adAccountId\", date, spend, purchases, \
                              \"purchaseValue\", orders, revenue, \"marketingCost\", \
                              profit, roas, \"calculatedAt\") \
                             VALUES ($1::uuid, gen_random_uuid(), $2::uuid, $3::date, \
                              $4::numeric, $5, $6::numeric, $7, $8::numeric, \
                              $9::numeric, $10::numeric, $11::numeric, now())",
                        )
                        .bind(t)
                        .bind(account)
                        .bind(&key)
                        .bind(spend.to_string())
                        .bind(purchases)
                        .bind(purchase_value.to_string())
                        .bind(orders)
                        .bind(round2(revenue).to_string())
                        .bind(round2(cost).to_string())
                        .bind(round2(revenue - cost).to_string())
                        .bind(roas)
                        .execute(&mut *conn)
                        .await
                        .map_err(repo::db_err)?;
                        rebuilt += 1;
                    }
                }
                day += Duration::days(1);
            }
            Ok::<_, ApiError>(rebuilt)
        })
    })
    .await?;
    Ok(Json(json!({
        "rebuilt": rebuilt,
        "from": format!("{}T00:00:00.000Z", fmt_day(start)),
        "to": format!("{}T00:00:00.000Z", fmt_day(end)),
    })))
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used)]
mod tests {
    use super::*;
    #[test]
    fn range_defaults_and_explicit() {
        let (from, to) = range(Some("2026-12-01"), Some("2026-12-10")).unwrap();
        assert_eq!(iso(from), "2026-12-01T00:00:00Z");
        assert!(iso(to).starts_with("2026-12-10T23:59:59"));
        let (from, to) = range(None, Some("2026-12-10")).unwrap();
        assert_eq!((to - from).whole_days(), 29);
        assert!(range(Some("nope"), None).is_err());
    }
    #[test]
    fn bucket_labels() {
        let rows = vec![
            DayRow {
                date: "2026-12-21".into(),
                spend: dec(Some("10")),
                revenue: dec(Some("30")),
                cost: dec(Some("5")),
                profit: dec(Some("25")),
                orders: 1,
            },
            DayRow {
                date: "2026-12-22".into(),
                spend: dec(Some("10")),
                revenue: dec(Some("10")),
                cost: dec(Some("5")),
                profit: dec(Some("5")),
                orders: 1,
            },
            DayRow {
                date: "2027-01-04".into(),
                spend: dec(Some("1")),
                revenue: dec(Some("2")),
                cost: dec(Some("1")),
                profit: dec(Some("1")),
                orders: 1,
            },
        ];
        let weeks = bucket_series(&rows, "week");
        assert_eq!(weeks.len(), 2);
        assert_eq!(weeks[0]["label"], json!("2026-W52"));
        assert_eq!(weeks[0]["start"], json!("2026-12-21"));
        assert_eq!(weeks[0]["spend"], json!(20.0));
        let months = bucket_series(&rows, "month");
        assert_eq!(months[0]["label"], json!("2026-12"));
        assert_eq!(months[0]["end"], json!("2026-12-31"));
        assert_eq!(bucket_bounds("2026-05-15", "quarter").0, "2026-Q2");
        assert_eq!(bucket_bounds("2026-05-15", "year").2, "2026-12-31");
        let day = bucket_series(&rows, "day");
        assert_eq!(day[0]["label"], json!("2026-12-21"));
    }
    #[test]
    fn money_exact_and_ratio_null() {
        assert_eq!(num(dec(Some("0.10")) + dec(Some("0.20"))), json!(0.3));
        assert_eq!(ratio2(dec(Some("10")), Decimal::ZERO), Value::Null);
        assert_eq!(ratio2(dec(Some("25")), dec(Some("10"))), json!(2.5));
        assert_eq!(round2(dec(Some("1.005"))), json!(1.0)); // Node float parity
    }
}
