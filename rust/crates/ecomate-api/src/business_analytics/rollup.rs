//! Analytics daily rollup: derive + whole-day replace backfill +
//! coverage. Node: `business-analytics/rollups/rollup-derive.ts`,
//! `rollup-refresh.service.ts`, `internal-rollup.controller.ts`.
//! Buckets keyed (Dhaka day, status, channel); each measure dated
//! by its own event day, mirroring computePnl branch-for-branch
//! (see pnl.rs) so summed buckets foot to the P&L. Money exact
//! Decimal, rounded 2dp per row (Node round2).
use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::net::SocketAddr;

use axum::Json;
use axum::extract::{ConnectInfo, Query, State};
use axum::http::HeaderMap;
use ecomate_db::{TxOptions, with_tenant};
use ecomate_domain::analytics::parse_iso_instant_ms;
use rust_decimal::Decimal;
use serde::Deserialize;
use serde_json::{Value, json};
use uuid::Uuid;

use super::cohort::{CodSettlement, CohortMode, OrderRow, fetch_orders, load_settlements};
use super::dto::{ApiError, FilterQuery, HandlerResult};
use super::handlers::BusinessAnalyticsState;
use super::metric::{
    allocate_discount, cogs_line_state, collection_kind, fulfillment_cost_state, infer_dcr,
    resolve_partial, resolve_return, resolve_revenue_event, round2,
};
use super::return_impact::{compute_received_return_impact, received_return_quantities};

#[derive(Default, Clone)]
pub struct Bucket {
    pub day: String,
    pub status: String,
    pub channel: String,
    pub recognised_orders: i64,
    pub gross_sales: Decimal,
    pub discounts: Decimal,
    pub cogs: Decimal,
    pub fulfillment_cost: Decimal,
    pub payment_fees: Decimal,
    pub delivery_charge_retained: Decimal,
    pub partial_orders: i64,
    pub partial_gross_sales: Decimal,
    pub partial_net_sales: Decimal,
    pub partial_returned_amount: Decimal,
    pub cost_not_set_units: i64,
    pub cost_not_set_amount: Decimal,
    pub cost_not_set_lines: i64,
    pub cogs_actual_units: i64,
    pub cogs_estimated_units: i64,
    pub cogs_unavailable_units: i64,
    pub cogs_unavailable_items: i64,
    pub ship_actual_orders: i64,
    pub ship_estimated_orders: i64,
    pub ship_unavailable_orders: i64,
    pub paid_payments: i64,
    pub payments_with_fee: i64,
    pub payments_without_fee: i64,
    pub online_recognised_orders: i64,
    pub cod_recognised_orders: i64,
    pub cod_settled_orders: i64,
    pub cod_unsettled_orders: i64,
    pub delivery_charge_inferences: i64,
    pub excluded_cod_shipping_charge: Decimal,
    pub returns_amount: Decimal,
    pub returned_cogs: Decimal,
    pub damaged_cogs: Decimal,
    pub return_events: i64,
    pub received_return_events: i64,
    pub refunds_reversal: Decimal,
    pub informational_refunds: Decimal,
    pub cash_collected: Decimal,
    pub cash_payments: i64,
    pub booked_amount: Decimal,
    pub booked_orders: i64,
    pub net_sales: Decimal,
    pub cogs_net: Decimal,
}

/// Dhaka day key (YYYY-MM-DD) of an epoch-ms instant (UTC+6).
pub fn dhaka_day_key(ms: i64) -> String {
    let dt = time::OffsetDateTime::from_unix_timestamp((ms + 6 * 3_600_000).div_euclid(1000))
        .unwrap_or(time::OffsetDateTime::UNIX_EPOCH);
    format!("{:04}-{:02}-{:02}", dt.year(), dt.month() as u8, dt.day())
}

fn day_start_ms(day: &str) -> Option<i64> {
    let (y, rest) = day.split_once('-')?;
    let (m, d) = rest.split_once('-')?;
    let month = match m.parse::<u8>().ok()? {
        1 => time::Month::January,
        2 => time::Month::February,
        3 => time::Month::March,
        4 => time::Month::April,
        5 => time::Month::May,
        6 => time::Month::June,
        7 => time::Month::July,
        8 => time::Month::August,
        9 => time::Month::September,
        10 => time::Month::October,
        11 => time::Month::November,
        12 => time::Month::December,
        _ => return None,
    };
    let date = time::Date::from_calendar_date(y.parse().ok()?, month, d.parse().ok()?).ok()?;
    // Julian day 2440588 = 1970-01-01; Dhaka day starts 18:00Z prior.
    Some((i64::from(date.to_julian_day()) - 2_440_588) * 86_400_000 - 6 * 3_600_000)
}

fn next_day(day: &str) -> Option<String> {
    Some(dhaka_day_key(day_start_ms(day)? + 86_400_000))
}

fn valid_day(day: &str) -> bool {
    day.len() == 10
        && day.bytes().enumerate().all(|(i, b)| {
            if i == 4 || i == 7 {
                b == b'-'
            } else {
                b.is_ascii_digit()
            }
        })
        && day_start_ms(day).is_some()
}

/// Node resolveRollupChannel: canonical, else legacy mapped,
/// else the legacy value itself, else UNKNOWN.
pub fn resolve_channel(channel: Option<&str>, sales_channel: Option<&str>) -> String {
    if let Some(c) = channel.filter(|c| !c.is_empty()) {
        return c.to_string();
    }
    match sales_channel {
        Some("WEBSITE") => "WEBSITE".into(),
        Some("POS") => "POS".into(),
        Some("CALL") => "PHONE_CALL".into(),
        Some("FACEBOOK" | "INSTAGRAM" | "TIKTOK" | "MESSENGER" | "WHATSAPP" | "THREADS") => {
            "MESSAGING".into()
        }
        Some(other) if !other.is_empty() => other.to_string(),
        _ => "UNKNOWN".into(),
    }
}

/// Distinct Dhaka days touched by received returns (receipt days
/// + later-damage log days). Node receivedReturnDays.
fn received_return_days(order: &OrderRow) -> Vec<String> {
    let mut days = BTreeSet::new();
    for r in &order.returns {
        if let Some(at) = r.received_at_ms {
            days.insert(dhaka_day_key(at));
        }
        if let Some(lines) = r.items.as_array() {
            for line in lines {
                if let Some(log) = line.get("damageLog").and_then(Value::as_array) {
                    for e in log {
                        if e.get("phase").and_then(Value::as_str) == Some("later")
                            && let Some(at) = e
                                .get("at")
                                .and_then(Value::as_str)
                                .and_then(parse_iso_instant_ms)
                        {
                            days.insert(dhaka_day_key(at));
                        }
                    }
                }
            }
        }
    }
    days.into_iter().collect()
}

/// Node deriveDailyRollups over candidate orders.
pub fn derive(orders: &[OrderRow], settlements: &HashMap<String, CodSettlement>) -> Vec<Bucket> {
    let mut buckets: BTreeMap<(String, String, String), Bucket> = BTreeMap::new();
    for order in orders {
        let status = order.status_name.clone();
        let channel = resolve_channel(order.channel.as_deref(), order.sales_channel.as_deref());
        fn bucket<'a>(
            buckets: &'a mut BTreeMap<(String, String, String), Bucket>,
            status: &str,
            channel: &str,
            day: String,
        ) -> &'a mut Bucket {
            buckets
                .entry((day.clone(), status.to_string(), channel.to_string()))
                .or_insert_with(|| Bucket {
                    day,
                    status: status.to_string(),
                    channel: channel.to_string(),
                    ..Bucket::default()
                })
        }
        macro_rules! bucket {
            ($day:expr) => {
                bucket(&mut buckets, &status, &channel, $day)
            };
        }
        let rev = resolve_revenue_event(
            &order.timeline,
            order.dispatch_delivered_at_ms,
            &order.status_name,
        );
        let ret = resolve_return(&order.timeline, rev.revenue_date_ms);
        let (partial_recognised, partial_at) = resolve_partial(&order.status_name, &order.timeline);
        let revenue_date = if rev.recognised {
            rev.revenue_date_ms
        } else {
            partial_at
        };
        let recognised_ever = rev.recognised || partial_recognised;
        let line_grosses = order.line_grosses();
        let gross_sum: Decimal = line_grosses.iter().sum();
        let allocated = allocate_discount(&line_grosses, order.effective_discount());
        let line_nets: Vec<Decimal> = allocated.iter().map(|(_, net)| *net).collect();

        if rev.recognised {
            if ret.reverses_revenue
                && let Some(at) = ret.return_at_ms
            {
                let b = bucket!(dhaka_day_key(at));
                b.return_events += 1;
                b.returns_amount += line_nets.iter().sum::<Decimal>();
                for item in &order.items {
                    if let Some(cost) = item.cost_snapshot {
                        b.returned_cogs += cost * Decimal::from(item.quantity);
                    }
                    b.returned_cogs += item.addon_cost_amount;
                }
            }
            let was_returned = ret.reverses_revenue && ret.return_at_ms.is_some();
            for refund in &order.refunds {
                if refund.status != "completed" {
                    continue;
                }
                let at = refund.processed_at_ms.unwrap_or(refund.created_at_ms);
                let b = bucket!(dhaka_day_key(at));
                if was_returned {
                    b.informational_refunds += refund.amount;
                } else {
                    b.refunds_reversal += refund.amount;
                }
            }
        } else {
            for refund in &order.refunds {
                if refund.status != "completed" {
                    continue;
                }
                let at = refund.processed_at_ms.unwrap_or(refund.created_at_ms);
                bucket!(dhaka_day_key(at)).informational_refunds += refund.amount;
            }
        }

        if recognised_ever && !order.returns.is_empty() {
            for day in received_return_days(order) {
                let Some(start) = day_start_ms(&day) else {
                    continue;
                };
                let impact = compute_received_return_impact(
                    &order.returns,
                    &order.return_match_items(),
                    (start, start + 86_399_999),
                );
                if rev.recognised && !partial_recognised && !ret.reverses_revenue {
                    let b = bucket!(day.clone());
                    b.returns_amount += impact.value;
                    b.returned_cogs += impact.cogs_reversal;
                    b.received_return_events += impact.events;
                }
                if partial_recognised
                    || (ret.reverses_revenue
                        && ret.return_at_ms.is_some_and(|at| dhaka_day_key(at) == day))
                {
                    bucket!(day.clone()).damaged_cogs += impact.receive_damage_cost;
                }
                if impact.later_damage_expense != Decimal::ZERO {
                    bucket!(day).damaged_cogs += impact.later_damage_expense;
                }
            }
        }

        if recognised_ever && let Some(at) = revenue_date {
            let b = bucket!(dhaka_day_key(at));
            b.recognised_orders += 1;
            if partial_recognised {
                let returned_qty =
                    received_return_quantities(&order.returns, &order.return_match_items());
                let (mut kept_gross, mut kept_net) = (Decimal::ZERO, Decimal::ZERO);
                for (i, item) in order.items.iter().enumerate() {
                    let kept = (item.quantity - returned_qty.get(i).copied().unwrap_or(0)).max(0);
                    if kept == 0 {
                        continue;
                    }
                    let share = Decimal::from(kept) / Decimal::from(item.quantity);
                    kept_gross += item.price * Decimal::from(kept) + item.addon_amount * share;
                    kept_net += line_nets[i] * share;
                    b.partial_returned_amount += item.price * Decimal::from(item.quantity - kept)
                        + item.addon_amount * (Decimal::ONE - share);
                    b.cogs += item.addon_cost_amount * share;
                    if item.cost_type.as_deref() == Some("not_set")
                        && let Some(cost) = item.cost_snapshot
                    {
                        b.cogs += cost * Decimal::from(kept);
                        b.cost_not_set_units += kept;
                        b.cost_not_set_amount += cost * Decimal::from(kept);
                        b.cost_not_set_lines += 1;
                        continue;
                    }
                    let state = cogs_line_state(
                        item.cost_snapshot,
                        if item.cost_type.as_deref() == Some("not_set") {
                            None
                        } else {
                            item.cost_type.as_deref()
                        },
                    );
                    match item.cost_snapshot {
                        Some(cost) => {
                            b.cogs += cost * Decimal::from(kept);
                            if state == "actual" {
                                b.cogs_actual_units += kept;
                            } else {
                                b.cogs_estimated_units += kept;
                            }
                        }
                        None => {
                            b.cogs_unavailable_units += kept;
                            b.cogs_unavailable_items += 1;
                        }
                    }
                }
                b.gross_sales += kept_gross;
                b.discounts += kept_gross - kept_net;
                b.partial_orders += 1;
                b.partial_gross_sales += kept_gross;
                b.partial_net_sales += kept_net;
            } else {
                b.gross_sales += gross_sum;
                b.discounts += allocated.iter().map(|(a, _)| *a).sum::<Decimal>();
                for item in &order.items {
                    b.cogs += item.addon_cost_amount;
                    if item.cost_type.as_deref() == Some("not_set")
                        && let Some(cost) = item.cost_snapshot
                    {
                        b.cogs += cost * Decimal::from(item.quantity);
                        b.cost_not_set_units += item.quantity;
                        b.cost_not_set_amount += cost * Decimal::from(item.quantity);
                        b.cost_not_set_lines += 1;
                        continue;
                    }
                    let state = cogs_line_state(
                        item.cost_snapshot,
                        if item.cost_type.as_deref() == Some("not_set") {
                            None
                        } else {
                            item.cost_type.as_deref()
                        },
                    );
                    match item.cost_snapshot {
                        Some(cost) => {
                            b.cogs += cost * Decimal::from(item.quantity);
                            if state == "actual" {
                                b.cogs_actual_units += item.quantity;
                            } else {
                                b.cogs_estimated_units += item.quantity;
                            }
                        }
                        None => {
                            b.cogs_unavailable_units += item.quantity;
                            b.cogs_unavailable_items += 1;
                        }
                    }
                }
            }
            let ship_state =
                fulfillment_cost_state(order.shipping_cost, order.shipping_cost_source.as_deref());
            b.fulfillment_cost += order.shipping_cost.unwrap_or_default();
            match ship_state {
                "actual" => b.ship_actual_orders += 1,
                "estimated" => b.ship_estimated_orders += 1,
                _ => b.ship_unavailable_orders += 1,
            }
            for payment in &order.payments {
                if payment.status != "PAID" {
                    continue;
                }
                b.paid_payments += 1;
                match payment.fee_amount {
                    Some(fee) => {
                        b.payment_fees += fee;
                        b.payments_with_fee += 1;
                    }
                    None => b.payments_without_fee += 1,
                }
            }
            if collection_kind(order.payment_option_type.as_deref()) == "online" {
                b.online_recognised_orders += 1;
                let refund_total: Decimal = order
                    .refunds
                    .iter()
                    .filter(|x| x.status == "completed")
                    .map(|x| x.amount)
                    .sum();
                let (retained, inference) = infer_dcr(order.shipping_charge, refund_total);
                b.delivery_charge_retained += retained;
                if inference != "none" {
                    b.delivery_charge_inferences += 1;
                }
            } else {
                b.cod_recognised_orders += 1;
                let retained = settlements
                    .get(&order.id)
                    .filter(|s| s.state == "actual")
                    .and_then(|s| s.delivery_charge_retained);
                match retained {
                    Some(v) => {
                        b.delivery_charge_retained += v;
                        b.cod_settled_orders += 1;
                    }
                    None => {
                        b.cod_unsettled_orders += 1;
                        b.excluded_cod_shipping_charge += order.shipping_charge;
                    }
                }
            }
        }

        for payment in &order.payments {
            if payment.status != "PAID" {
                continue;
            }
            let b = bucket!(dhaka_day_key(payment.created_at_ms));
            b.cash_collected += payment.amount;
            b.cash_payments += 1;
        }
        let b = bucket!(dhaka_day_key(order.created_at_ms));
        b.booked_orders += 1;
        b.booked_amount += order.total;
    }

    buckets
        .into_values()
        .map(|mut b| {
            b.net_sales = b.gross_sales - b.discounts - b.returns_amount - b.refunds_reversal;
            b.cogs_net = b.cogs - b.returned_cogs + b.damaged_cogs;
            for v in [
                &mut b.gross_sales,
                &mut b.discounts,
                &mut b.cogs,
                &mut b.fulfillment_cost,
                &mut b.payment_fees,
                &mut b.delivery_charge_retained,
                &mut b.partial_gross_sales,
                &mut b.partial_net_sales,
                &mut b.partial_returned_amount,
                &mut b.cost_not_set_amount,
                &mut b.excluded_cod_shipping_charge,
                &mut b.returns_amount,
                &mut b.returned_cogs,
                &mut b.damaged_cogs,
                &mut b.refunds_reversal,
                &mut b.informational_refunds,
                &mut b.cash_collected,
                &mut b.booked_amount,
                &mut b.net_sales,
                &mut b.cogs_net,
            ] {
                *v = round2(*v);
            }
            b
        })
        .collect()
}

// ── handlers ────────────────────────────────────────────────────

#[derive(Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RollupQuery {
    pub tenant_id: Option<String>,
    pub slug: Option<String>,
    pub from_day: Option<String>,
    pub to_day: Option<String>,
}

#[derive(Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RollupBody {
    pub from_day: Option<String>,
    pub to_day: Option<String>,
}

/// Platform service token (entitlements pattern): env secret in
/// x-platform-service-token, direct private peer, no forwarding.
fn assert_platform_token(headers: &HeaderMap, peer: SocketAddr) -> Result<(), ApiError> {
    let expected = std::env::var("INTERNAL_SERVICE_SECRET").unwrap_or_default();
    let forwarded = headers.keys().any(|k| {
        let k = k.as_str();
        k.starts_with("x-forwarded-") || k == "forwarded"
    });
    let provided = headers
        .get("x-platform-service-token")
        .and_then(|v| v.to_str().ok());
    let ip = peer.ip();
    let private = match ip {
        std::net::IpAddr::V4(v4) => v4.is_private() || v4.is_loopback(),
        std::net::IpAddr::V6(v6) => v6.is_loopback() || (v6.segments()[0] & 0xfe00) == 0xfc00,
    };
    let ok = !expected.is_empty()
        && !forwarded
        && private
        && provided.is_some_and(|p| {
            p.len() == expected.len()
                && p.bytes()
                    .zip(expected.bytes())
                    .fold(0u8, |acc, (a, b)| acc | (a ^ b))
                    == 0
        });
    if ok {
        Ok(())
    } else {
        Err(ApiError(ecomate_core::error::HttpError::new(
            401,
            "Invalid platform service token",
        )))
    }
}

fn validate_query(q: &RollupQuery) -> Result<Uuid, ApiError> {
    let (Some(tenant), Some(slug)) = (&q.tenant_id, &q.slug) else {
        return Err(ApiError::bad("tenantId and slug are required"));
    };
    if slug.is_empty() || slug.len() > 80 {
        return Err(ApiError::bad("slug must be 1-80 characters"));
    }
    let tenant = tenant
        .parse::<Uuid>()
        .map_err(|_| ApiError::bad("tenantId must be a UUID"))?;
    for (name, day) in [("fromDay", &q.from_day), ("toDay", &q.to_day)] {
        if let Some(day) = day
            && !valid_day(day)
        {
            return Err(ApiError::bad(format!("{name} must be YYYY-MM-DD")));
        }
    }
    Ok(tenant)
}

/// Resolve [from, to]: toDay default today Dhaka; fromDay
/// default earliest Dhaka day of min(revenueDate)/min(createdAt)
/// over non-trashed SALE orders, else toDay.
async fn resolve_range(
    state: &BusinessAnalyticsState,
    tenant: Uuid,
    from: Option<String>,
    to: Option<String>,
) -> Result<(String, String), ApiError> {
    let to = to
        .unwrap_or_else(|| dhaka_day_key(time::OffsetDateTime::now_utc().unix_timestamp() * 1000));
    let from = match from {
        Some(f) => f,
        None => {
            let earliest: Option<i64> =
                with_tenant(&state.db, tenant, super::handlers::read_opts(), |conn| {
                    Box::pin(async move {
                        let row: Option<(Option<i64>,)> = sqlx::query_as(
                            "SELECT (extract(epoch from (LEAST( \
                             min(\"revenueDate\"), min(\"createdAt\")) \
                             AT TIME ZONE 'UTC')) * 1000)::bigint \
                             FROM \"Order\" WHERE tenant_id = $1::uuid \
                             AND \"trashedAt\" IS NULL AND kind::text = 'SALE'",
                        )
                        .bind(tenant)
                        .fetch_optional(&mut *conn)
                        .await
                        .map_err(ApiError::from)?;
                        Ok::<_, ApiError>(row.and_then(|r| r.0))
                    })
                })
                .await?;
            earliest.map(dhaka_day_key).unwrap_or_else(|| to.clone())
        }
    };
    if from > to {
        return Err(ApiError::bad("fromDay must be on or before toDay"));
    }
    Ok((from, to))
}

fn days_inclusive(from: &str, to: &str) -> Vec<String> {
    let mut days = Vec::new();
    let mut cur = from.to_string();
    loop {
        days.push(cur.clone());
        if cur.as_str() >= to {
            break;
        }
        match next_day(&cur) {
            Some(n) => cur = n,
            None => break,
        }
    }
    days
}

async fn coverage_report(
    state: &BusinessAnalyticsState,
    tenant: Uuid,
    from: &str,
    to: &str,
) -> Result<Value, ApiError> {
    let (from_owned, to_owned) = (from.to_string(), to.to_string());
    let (present, earliest, latest, total_rows) =
        with_tenant(&state.db, tenant, super::handlers::read_opts(), |conn| {
            Box::pin(async move {
                let present: Vec<(String,)> = sqlx::query_as(
                    "SELECT DISTINCT date::text FROM \"AnalyticsDailyRollup\" \
                     WHERE tenant_id = $1::uuid AND date >= $2::date \
                     AND date <= $3::date",
                )
                .bind(tenant)
                .bind(&from_owned)
                .bind(&to_owned)
                .fetch_all(&mut *conn)
                .await
                .map_err(ApiError::from)?;
                let agg: (Option<String>, Option<String>, i64) = sqlx::query_as(
                    "SELECT min(date)::text, max(date)::text, count(*)::bigint \
                     FROM \"AnalyticsDailyRollup\" WHERE tenant_id = $1::uuid",
                )
                .bind(tenant)
                .fetch_one(&mut *conn)
                .await
                .map_err(ApiError::from)?;
                Ok::<_, ApiError>((
                    present.into_iter().map(|r| r.0).collect::<BTreeSet<_>>(),
                    agg.0,
                    agg.1,
                    agg.2,
                ))
            })
        })
        .await?;
    let days = days_inclusive(from, to);
    let missing: Vec<String> = days
        .iter()
        .filter(|d| !present.contains(*d))
        .cloned()
        .collect();
    Ok(json!({
        "tenantId": tenant.to_string(),
        "fromDay": from,
        "toDay": to,
        "totalDays": days.len(),
        "daysWithRows": days.len() - missing.len(),
        "missingDays": missing,
        "fullyCovered": missing.is_empty(),
        "earliestRollupDay": earliest,
        "latestRollupDay": latest,
        "totalRows": total_rows,
    }))
}

/// POST /api/internal/analytics-rollups/backfill
pub async fn rollup_backfill(
    State(state): State<BusinessAnalyticsState>,
    headers: HeaderMap,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    Query(q): Query<RollupQuery>,
    body: Option<Json<RollupBody>>,
) -> HandlerResult {
    assert_platform_token(&headers, peer)?;
    let tenant = validate_query(&q)?;
    let body = body.map(|Json(b)| b).unwrap_or_default();
    for (name, day) in [("fromDay", &body.from_day), ("toDay", &body.to_day)] {
        if let Some(day) = day
            && !valid_day(day)
        {
            return Err(ApiError::bad(format!("{name} must be YYYY-MM-DD")));
        }
    }
    let (from, to) = resolve_range(
        &state,
        tenant,
        body.from_day.or(q.from_day),
        body.to_day.or(q.to_day),
    )
    .await?;
    // Candidate superset: every non-trashed SALE order (Node's
    // per-day predicates select a subset; derive buckets by
    // event day, so whole-day rows are identical).
    let (orders, settlements) =
        with_tenant(&state.db, tenant, super::handlers::read_opts(), |conn| {
            Box::pin(async move {
                let orders =
                    fetch_orders(conn, tenant, &FilterQuery::default(), CohortMode::All, 0, 0)
                        .await?;
                let settlements = load_settlements(conn, tenant, &orders).await?;
                Ok::<_, ApiError>((orders, settlements))
            })
        })
        .await?;
    let rows = derive(&orders, &settlements);
    let days = days_inclusive(&from, &to);
    let mut rows_written = 0usize;
    for day in &days {
        let day_rows: Vec<Bucket> = rows.iter().filter(|r| &r.day == day).cloned().collect();
        rows_written += day_rows.len();
        let day_owned = day.clone();
        with_tenant(&state.db, tenant, TxOptions::default(), |conn| {
            Box::pin(async move {
                sqlx::query(
                    "DELETE FROM \"AnalyticsDailyRollup\" \
                     WHERE tenant_id = $1::uuid AND date = $2::date",
                )
                .bind(tenant)
                .bind(&day_owned)
                .execute(&mut *conn)
                .await
                .map_err(ApiError::from)?;
                for r in &day_rows {
                    insert_bucket(conn, tenant, r).await?;
                }
                Ok::<_, ApiError>(())
            })
        })
        .await?;
    }
    let coverage = coverage_report(&state, tenant, &from, &to).await?;
    Ok(Json(json!({
        "tenantId": tenant.to_string(),
        "fromDay": from,
        "toDay": to,
        "daysProcessed": days.len(),
        "rowsWritten": rows_written,
        "coverage": coverage,
    })))
}

async fn insert_bucket(
    conn: &mut sqlx::PgConnection,
    tenant: Uuid,
    r: &Bucket,
) -> Result<(), ApiError> {
    let m = |d: Decimal| d.normalize().to_string();
    sqlx::query(
        "INSERT INTO \"AnalyticsDailyRollup\" (tenant_id,id,date,status,channel, \
         \"recognisedOrders\",\"grossSales\",discounts,cogs,\"fulfillmentCost\", \
         \"paymentFees\",\"deliveryChargeRetained\",\"partialOrders\", \
         \"partialGrossSales\",\"partialNetSales\",\"partialReturnedAmount\", \
         \"costNotSetUnits\",\"costNotSetAmount\",\"costNotSetLines\", \
         \"cogsActualUnits\",\"cogsEstimatedUnits\",\"cogsUnavailableUnits\", \
         \"cogsUnavailableItems\",\"shipActualOrders\",\"shipEstimatedOrders\", \
         \"shipUnavailableOrders\",\"paidPayments\",\"paymentsWithFee\", \
         \"paymentsWithoutFee\",\"onlineRecognisedOrders\",\"codRecognisedOrders\", \
         \"codSettledOrders\",\"codUnsettledOrders\",\"deliveryChargeInferences\", \
         \"excludedCodShippingCharge\",\"returnsAmount\",\"returnedCogs\", \
         \"damagedCogs\",\"returnEvents\",\"receivedReturnEvents\", \
         \"refundsReversal\",\"informationalRefunds\",\"cashCollected\", \
         \"cashPayments\",\"bookedAmount\",\"bookedOrders\",\"netSales\",\"cogsNet\", \
         \"createdAt\",\"updatedAt\") VALUES ($1::uuid,$2,$3::date,$4,$5, \
         $6,$7::numeric,$8::numeric,$9::numeric,$10::numeric,$11::numeric, \
         $12::numeric,$13,$14::numeric,$15::numeric,$16::numeric,$17, \
         $18::numeric,$19,$20,$21,$22,$23,$24,$25,$26,$27,$28,$29,$30,$31, \
         $32,$33,$34,$35::numeric,$36::numeric,$37::numeric,$38::numeric, \
         $39,$40,$41::numeric,$42::numeric,$43::numeric,$44,$45::numeric, \
         $46,$47::numeric,$48::numeric,now(),now())",
    )
    .bind(tenant)
    .bind(Uuid::new_v4().to_string())
    .bind(&r.day)
    .bind(&r.status)
    .bind(&r.channel)
    .bind(r.recognised_orders as i32)
    .bind(m(r.gross_sales))
    .bind(m(r.discounts))
    .bind(m(r.cogs))
    .bind(m(r.fulfillment_cost))
    .bind(m(r.payment_fees))
    .bind(m(r.delivery_charge_retained))
    .bind(r.partial_orders as i32)
    .bind(m(r.partial_gross_sales))
    .bind(m(r.partial_net_sales))
    .bind(m(r.partial_returned_amount))
    .bind(r.cost_not_set_units as i32)
    .bind(m(r.cost_not_set_amount))
    .bind(r.cost_not_set_lines as i32)
    .bind(r.cogs_actual_units as i32)
    .bind(r.cogs_estimated_units as i32)
    .bind(r.cogs_unavailable_units as i32)
    .bind(r.cogs_unavailable_items as i32)
    .bind(r.ship_actual_orders as i32)
    .bind(r.ship_estimated_orders as i32)
    .bind(r.ship_unavailable_orders as i32)
    .bind(r.paid_payments as i32)
    .bind(r.payments_with_fee as i32)
    .bind(r.payments_without_fee as i32)
    .bind(r.online_recognised_orders as i32)
    .bind(r.cod_recognised_orders as i32)
    .bind(r.cod_settled_orders as i32)
    .bind(r.cod_unsettled_orders as i32)
    .bind(r.delivery_charge_inferences as i32)
    .bind(m(r.excluded_cod_shipping_charge))
    .bind(m(r.returns_amount))
    .bind(m(r.returned_cogs))
    .bind(m(r.damaged_cogs))
    .bind(r.return_events as i32)
    .bind(r.received_return_events as i32)
    .bind(m(r.refunds_reversal))
    .bind(m(r.informational_refunds))
    .bind(m(r.cash_collected))
    .bind(r.cash_payments as i32)
    .bind(m(r.booked_amount))
    .bind(r.booked_orders as i32)
    .bind(m(r.net_sales))
    .bind(m(r.cogs_net))
    .execute(&mut *conn)
    .await
    .map_err(ApiError::from)?;
    Ok(())
}

/// GET /api/internal/analytics-rollups/coverage
pub async fn rollup_coverage(
    State(state): State<BusinessAnalyticsState>,
    headers: HeaderMap,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    Query(q): Query<RollupQuery>,
) -> HandlerResult {
    assert_platform_token(&headers, peer)?;
    let tenant = validate_query(&q)?;
    let (from, to) = resolve_range(&state, tenant, q.from_day, q.to_day).await?;
    Ok(Json(coverage_report(&state, tenant, &from, &to).await?))
}

#[cfg(test)]
#[allow(clippy::unwrap_used)]
mod tests {
    use super::*;
    use crate::business_analytics::cohort::{OrderItem, OrderPayment, OrderRefund};

    fn order() -> OrderRow {
        OrderRow {
            id: "o1".into(),
            display_id: "1".into(),
            total: Decimal::from(1100),
            subtotal: Decimal::from(1000),
            shipping_charge: Decimal::from(100),
            discount: Decimal::ZERO,
            discount_type: "fixed".into(),
            source: None,
            sales_channel: Some("FACEBOOK".into()),
            channel: None,
            sales_channel_type: None,
            marketing_channel: None,
            timeline: json!([{"status":"Delivered","timestamp":"2026-12-20T10:00:00.000Z"}]),
            created_at_ms: parse_iso_instant_ms("2026-12-19T10:00:00.000Z").unwrap(),
            payment_option_type: Some("FULL_PAYMENT".into()),
            payment_status: None,
            customer_id: None,
            customer_phone: None,
            guest_phone: None,
            shipping_cost: Some(Decimal::from(80)),
            shipping_cost_source: Some("manual".into()),
            tracking_session_id: None,
            status_name: "Delivered".into(),
            items: vec![OrderItem {
                id: "i1".into(),
                product_id: Some("p1".into()),
                variant_id: None,
                price: Decimal::from(500),
                quantity: 2,
                cost_snapshot: Some(Decimal::from(300)),
                cost_type: Some("actual".into()),
                addon_amount: Decimal::ZERO,
                addon_cost_amount: Decimal::ZERO,
                source_warehouse_id: None,
                category_ids: vec![],
                primary_category: None,
                combo_components: vec![],
                marketing_cost: Decimal::ZERO,
            }],
            payments: vec![OrderPayment {
                amount: Decimal::from(1100),
                status: "PAID".into(),
                gateway_code: "bkash".into(),
                fee_amount: Some(Decimal::from(20)),
                applied_credit_amount: None,
                created_at_ms: parse_iso_instant_ms("2026-12-19T11:00:00.000Z").unwrap(),
            }],
            refunds: vec![OrderRefund {
                amount: Decimal::from(100),
                status: "completed".into(),
                processed_at_ms: parse_iso_instant_ms("2026-12-21T10:00:00.000Z"),
                created_at_ms: parse_iso_instant_ms("2026-12-21T09:00:00.000Z").unwrap(),
            }],
            returns: vec![],
            dispatch_delivered_at_ms: None,
            attribution_slug: None,
            channel_entity: None,
            source_slug: None,
            acquisition_type: None,
            customer_city: None,
            customer_state: None,
            customer_zip: None,
            customer_name: None,
            customer_profile_phone: None,
        }
    }

    #[test]
    fn derive_buckets_by_event_day() {
        let rows = derive(&[order()], &HashMap::new());
        assert_eq!(rows.len(), 3);
        let booked = rows.iter().find(|r| r.day == "2026-12-19").unwrap();
        assert_eq!(booked.channel, "MESSAGING");
        assert_eq!(booked.booked_amount, Decimal::from(1100));
        assert_eq!(booked.cash_collected, Decimal::from(1100));
        let recog = rows.iter().find(|r| r.day == "2026-12-20").unwrap();
        assert_eq!(recog.recognised_orders, 1);
        assert_eq!(recog.gross_sales, Decimal::from(1000));
        assert_eq!(recog.cogs, Decimal::from(600));
        assert_eq!(recog.payment_fees, Decimal::from(20));
        // Online, completed refund 100 >= shipping 100: retained 0.
        assert_eq!(recog.delivery_charge_retained, Decimal::ZERO);
        assert_eq!(recog.delivery_charge_inferences, 1);
        let refund = rows.iter().find(|r| r.day == "2026-12-21").unwrap();
        assert_eq!(refund.refunds_reversal, Decimal::from(100));
        assert_eq!(refund.net_sales, Decimal::from(-100));
    }

    #[test]
    fn channel_and_days() {
        assert_eq!(resolve_channel(None, Some("CALL")), "PHONE_CALL");
        assert_eq!(resolve_channel(Some("WEBSITE"), Some("POS")), "WEBSITE");
        assert_eq!(resolve_channel(None, Some("CUSTOM_X")), "CUSTOM_X");
        assert_eq!(resolve_channel(None, None), "UNKNOWN");
        assert_eq!(
            days_inclusive("2026-12-30", "2027-01-02"),
            vec!["2026-12-30", "2026-12-31", "2027-01-01", "2027-01-02"]
        );
        assert!(valid_day("2026-12-25"));
        assert!(!valid_day("2026-13-01"));
        assert!(!valid_day("25-12-2026"));
    }
}
