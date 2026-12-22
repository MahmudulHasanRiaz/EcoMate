//! Sales pure compute. Node: `analytics-sales.service.ts`
//! computeFunnel/computePipeline/breakdowns/coverage.
use rust_decimal::Decimal;
use serde_json::{Value, json};
use std::collections::{HashMap, HashSet};

use super::cohort::OrderRow;
use super::context::number;
use super::dto::p8_enabled;
use super::handlers_fulfillment::settle_order;
use super::metric::{
    allocate_discount, collection_kind, recognition_group, resolve_return, resolve_revenue_event,
    timeline_entries,
};
use super::return_impact::compute_received_return_impact;

fn chain_index(status: &str) -> Option<i64> {
    Some(match status {
        "Pending" | "Payment Pending" | "Payment Verifying" | "Hold" | "Recall" | "No Response" => {
            0
        }
        "Confirmed" => 1,
        "Packed" | "Packing Hold" => 2,
        "Shipping" | "Partial" => 3,
        "Delivered" | "Return Pending" => 4,
        _ => return None,
    })
}

fn has_delivered_ever(o: &OrderRow) -> bool {
    timeline_entries(&o.timeline)
        .iter()
        .any(|(s, at)| s == "Delivered" && at.is_some())
        || o.dispatch_delivered_at_ms.is_some()
}
fn has_return_ever(o: &OrderRow) -> bool {
    timeline_entries(&o.timeline)
        .iter()
        .any(|(s, at)| (s == "Returned" || s == "Damaged") && at.is_some())
        || o.status_name == "Returned"
        || o.status_name == "Damaged"
}
fn has_cancelled_ever(o: &OrderRow) -> bool {
    o.status_name == "Cancelled"
        || timeline_entries(&o.timeline)
            .iter()
            .any(|(s, _)| s == "Cancelled")
}

pub(crate) fn compute_funnel(orders: &[OrderRow], start: i64, end: i64) -> Value {
    let cohort: Vec<&OrderRow> = orders
        .iter()
        .filter(|o| o.created_at_ms >= start && o.created_at_ms <= end)
        .collect();
    let booked_value: Decimal = cohort.iter().map(|o| o.total).sum();
    let reached = |index: i64| -> Vec<&OrderRow> {
        cohort
            .iter()
            .copied()
            .filter(|o| {
                chain_index(&o.status_name).is_some_and(|at| at >= index)
                    || timeline_entries(&o.timeline)
                        .iter()
                        .any(|(s, _)| chain_index(s).is_some_and(|at| at >= index))
                    || (index <= 4 && has_delivered_ever(o))
            })
            .collect()
    };
    let mut stages = vec![
        json!({"key":"add_to_cart","label":"Add to Cart","instrumented":false,
            "orders":null,"value":null,"shareOfBooked":null,"conversionFromPrev":null,
            "reason":"Not instrumented — cart events are not persisted internally (§8.7)"}),
        json!({"key":"checkout_started","label":"Checkout Started","instrumented":false,
            "orders":null,"value":null,"shareOfBooked":null,"conversionFromPrev":null,
            "reason":"Not instrumented — checkout-start events are not persisted internally (§8.7)"}),
        json!({"key":"booked","label":"Booked","instrumented":true,
            "orders":cohort.len(),"value":number(booked_value),
            "shareOfBooked":if cohort.is_empty() { Value::Null } else { json!(1) },
            "conversionFromPrev":null,"dateBasis":"Order.createdAt — intake only"}),
    ];
    let mut prev = cohort.len() as i64;
    for (key, label, index) in [
        ("confirmed", "Confirmed", 1),
        ("packed", "Packed", 2),
        ("shipping", "Shipping", 3),
        ("delivered", "Delivered", 4),
    ] {
        let rows = reached(index);
        let n = rows.len() as i64;
        stages.push(json!({
            "key": key, "label": label, "instrumented": true,
            "orders": n,
            "value": number(rows.iter().map(|o| o.total).sum::<Decimal>()),
            "shareOfBooked": if cohort.is_empty() { Value::Null }
                else { number(Decimal::from(n) / Decimal::from(cohort.len() as i64)) },
            "conversionFromPrev": if prev > 0 {
                number(Decimal::from(n) / Decimal::from(prev))
            } else { Value::Null },
            "dateBasis": "intake cohort reaching the stage (timeline transition or later status)",
        }));
        prev = n;
    }
    for (key, label, rows) in [
        (
            "returned",
            "Returned / Damaged",
            cohort
                .iter()
                .copied()
                .filter(|o| has_return_ever(o))
                .collect::<Vec<_>>(),
        ),
        (
            "cancelled",
            "Cancelled",
            cohort
                .iter()
                .copied()
                .filter(|o| has_cancelled_ever(o))
                .collect::<Vec<_>>(),
        ),
    ] {
        stages.push(json!({
            "key": key, "label": label, "instrumented": true,
            "orders": rows.len(),
            "value": number(rows.iter().map(|o| o.total).sum::<Decimal>()),
            "shareOfBooked": if cohort.is_empty() { Value::Null }
                else { number(Decimal::from(rows.len() as i64) / Decimal::from(cohort.len() as i64)) },
            "conversionFromPrev": null,
            "dateBasis": "intake cohort ever reaching the outcome (current status or timeline)",
        }));
    }
    Value::Array(stages)
}

pub(crate) fn compute_pipeline(orders: &[OrderRow]) -> Value {
    const NOTE: &str = "pipeline — not revenue (recognised only at Delivered)";
    let defs = [
        (
            "intake",
            "Intake (Pending / Payment Pending / Payment Verifying / Hold)",
        ),
        ("confirmed", "Confirmed"),
        ("packed", "Packed / Packing Hold"),
        ("shipping", "Shipping"),
        (
            "flagged",
            "Flagged (Partial / Return Pending, unrecognised)",
        ),
        (
            "undelivered_return",
            "Undelivered returns (no revenue recognised)",
        ),
        ("cancelled", "Cancelled (never recognised)"),
    ];
    let mut buckets: HashMap<&str, Vec<&OrderRow>> = HashMap::new();
    for order in orders {
        let rev = resolve_revenue_event(
            &order.timeline,
            order.dispatch_delivered_at_ms,
            &order.status_name,
        );
        if rev.recognised {
            continue;
        }
        let key = if order.status_name == "Cancelled" {
            "cancelled"
        } else if order.status_name == "Returned" || order.status_name == "Damaged" {
            "undelivered_return"
        } else if recognition_group(&order.status_name) == Some("pre_fulfilment") {
            "intake"
        } else if order.status_name == "Confirmed" {
            "confirmed"
        } else if order.status_name == "Packed" || order.status_name == "Packing Hold" {
            "packed"
        } else if order.status_name == "Shipping" {
            "shipping"
        } else {
            "flagged"
        };
        buckets.entry(key).or_default().push(order);
    }
    let mut total_orders = 0i64;
    let mut total_value = Decimal::ZERO;
    let stages: Vec<Value> = defs
        .iter()
        .map(|(key, label)| {
            let rows = buckets.get(key).cloned().unwrap_or_default();
            let value: Decimal = rows.iter().map(|o| o.total).sum();
            total_orders += rows.len() as i64;
            total_value += value;
            json!({"key":key,"label":label,"orders":rows.len(),
                "value":number(value),"note":NOTE})
        })
        .collect();
    json!({"stages": stages, "totalOrders": total_orders, "totalValue": number(total_value)})
}

pub(crate) fn payment_breakdown(orders: &[OrderRow], start: i64, end: i64) -> Value {
    let mut by_gateway: HashMap<String, (HashSet<String>, Decimal)> = HashMap::new();
    let (mut unpaid_orders, mut unpaid_value) = (0i64, Decimal::ZERO);
    for o in orders
        .iter()
        .filter(|o| o.created_at_ms >= start && o.created_at_ms <= end)
    {
        let paid: Vec<_> = o.payments.iter().filter(|p| p.status == "PAID").collect();
        if paid.is_empty() {
            unpaid_orders += 1;
            unpaid_value += o.total;
            continue;
        }
        let mut seen = HashSet::new();
        for p in paid {
            let gw = if p.gateway_code.is_empty() {
                "unknown".to_string()
            } else {
                p.gateway_code.clone()
            };
            let entry = by_gateway.entry(gw.clone()).or_default();
            entry.1 += p.amount;
            if seen.insert(gw) {
                entry.0.insert(o.id.clone());
            }
        }
    }
    let mut methods: Vec<(String, i64, Decimal)> = by_gateway
        .into_iter()
        .map(|(gw, (ids, amount))| (gw, ids.len() as i64, amount))
        .collect();
    methods.sort_by_key(|a| std::cmp::Reverse(a.2));
    json!({
        "methods": methods.iter().map(|(gw, orders, amount)| json!({
            "gateway": gw, "orders": orders, "amount": number(*amount),
            "note": "orders with ≥1 PAID payment of this method (multi-payment orders match multiple methods)",
        })).collect::<Vec<_>>(),
        "unpaid": {
            "orders": unpaid_orders,
            "bookedValue": number(unpaid_value),
            "note": "intake-cohort orders with zero PAID payments (Σ Order.total — intake value, not revenue)",
        },
    })
}

pub(crate) fn cancellations(orders: &[OrderRow], start: i64, end: i64) -> Value {
    let mut in_range: Vec<&OrderRow> = Vec::new();
    let mut undated = 0i64;
    for o in orders.iter().filter(|o| has_cancelled_ever(o)) {
        let at = timeline_entries(&o.timeline)
            .iter()
            .filter(|(s, _)| s == "Cancelled")
            .filter_map(|(_, at)| *at)
            .max();
        match at {
            None => {
                undated += 1;
                in_range.push(o);
            }
            Some(at) if at >= start && at <= end => in_range.push(o),
            _ => {}
        }
    }
    let prior_stage = |o: &OrderRow| -> &'static str {
        let mut best = 0i64;
        for (s, _) in timeline_entries(&o.timeline) {
            if s == "Cancelled" {
                continue;
            }
            if let Some(at) = chain_index(&s) {
                best = best.max(at);
            }
        }
        if o.status_name != "Cancelled"
            && let Some(at) = chain_index(&o.status_name)
        {
            best = best.max(at);
        }
        if has_delivered_ever(o) {
            "delivered"
        } else if best >= 3 {
            "shipping"
        } else if best >= 2 {
            "packed"
        } else if best >= 1 {
            "confirmed"
        } else {
            "intake"
        }
    };
    let by_prior: Vec<Value> = ["intake", "confirmed", "packed", "shipping", "delivered"]
        .iter()
        .map(|stage| {
            let rows: Vec<_> = in_range
                .iter()
                .filter(|o| prior_stage(o) == *stage)
                .collect();
            json!({"stage": stage, "orders": rows.len(),
                "value": number(rows.iter().map(|o| o.total).sum::<Decimal>())})
        })
        .collect();
    let group = |key_of: &dyn Fn(&OrderRow) -> String| -> Vec<Value> {
        let mut map: HashMap<String, (i64, Decimal)> = HashMap::new();
        for o in &in_range {
            let entry = map.entry(key_of(o)).or_default();
            entry.0 += 1;
            entry.1 += o.total;
        }
        let mut rows: Vec<_> = map.into_iter().collect();
        rows.sort_by_key(|a| std::cmp::Reverse(a.1.1));
        rows.iter()
            .map(|(key, (orders, value))| {
                json!({"key":key,"label":key,"orders":orders,"value":number(*value)})
            })
            .collect()
    };
    let mut out = json!({
        "total": in_range.len(),
        "totalValue": number(in_range.iter().map(|o| o.total).sum::<Decimal>()),
        "undated": undated,
        "dateBasis": "Cancelled transition (undated cancels count, never dated)",
        "byPriorStage": by_prior,
        "bySalesChannel": group(&|o| o.sales_channel.clone().unwrap_or_else(|| "unspecified".into())),
        "byChannel": group(&|o| o.channel.clone().unwrap_or_else(|| "unspecified".into())),
    });
    if p8_enabled() {
        out["bySalesChannelType"] = json!(group(&|o| o
            .sales_channel_type
            .clone()
            .unwrap_or_else(|| "unspecified".into())));
        out["byMarketingChannel"] = json!(group(&|o| o
            .marketing_channel
            .clone()
            .unwrap_or_else(|| "unspecified".into())));
    }
    out
}

pub(crate) fn return_breakdown(
    orders: &[OrderRow],
    start: i64,
    end: i64,
    recognised: i64,
) -> Value {
    let (mut events, mut units, mut cogs_unavailable) = (0i64, 0i64, 0i64);
    let (mut value, mut cogs_reversal) = (Decimal::ZERO, Decimal::ZERO);
    let (mut rec_events, mut rec_units, mut rec_undated) = (0i64, 0i64, 0i64);
    let (mut rec_value, mut rec_cogs) = (Decimal::ZERO, Decimal::ZERO);
    for o in orders {
        let rev = resolve_revenue_event(&o.timeline, o.dispatch_delivered_at_ms, &o.status_name);
        let ret = resolve_return(&o.timeline, rev.revenue_date_ms);
        if rev.recognised && !ret.reverses_revenue {
            let impact =
                compute_received_return_impact(&o.returns, &o.return_match_items(), (start, end));
            rec_events += impact.events;
            rec_value += impact.value;
            rec_units += impact.units;
            rec_cogs += impact.cogs_reversal;
            rec_undated += impact.undated_events;
        }
        if !ret.reverses_revenue {
            continue;
        }
        let Some(at) = ret.return_at_ms else { continue };
        if at < start || at > end {
            continue;
        }
        events += 1;
        let allocated = allocate_discount(&o.line_grosses(), o.effective_discount());
        value += allocated.iter().map(|(_, net)| *net).sum::<Decimal>();
        units += o.items.iter().map(|i| i.quantity).sum::<i64>();
        for item in &o.items {
            match item.cost_snapshot {
                None => cogs_unavailable += item.quantity,
                Some(cost) => cogs_reversal += cost * Decimal::from(item.quantity),
            }
        }
    }
    json!({
        "events": events,
        "value": number(value + rec_value),
        "units": units + rec_units,
        "cogsReversal": number(cogs_reversal + rec_cogs),
        "cogsUnavailableUnits": cogs_unavailable,
        "receivedEvents": rec_events,
        "receivedValue": number(rec_value),
        "receivedUnits": rec_units,
        "receivedCogsReversal": number(rec_cogs),
        "receivedUndatedEvents": rec_undated,
        "rate": if recognised > 0 {
            number(Decimal::from(events) / Decimal::from(recognised))
        } else { Value::Null },
        "rateBasis": "returnEvents / recognisedOrders — order-level incidence, never fractional",
        "dateBasis": "return transition (Returned / Damaged) + received partial return (receivedAt)",
    })
}

pub(crate) fn refund_classes(orders: &[OrderRow], start: i64, end: i64) -> Value {
    let mut acc: HashMap<&str, (HashSet<String>, Decimal)> = HashMap::new();
    for o in orders {
        let was_delivered = has_delivered_ever(o);
        let was_returned = timeline_entries(&o.timeline)
            .iter()
            .any(|(s, at)| (s == "Returned" || s == "Damaged") && at.is_some());
        for r in &o.refunds {
            if r.status != "completed" {
                continue;
            }
            let at = r.processed_at_ms.unwrap_or(r.created_at_ms);
            if at < start || at > end {
                continue;
            }
            let treatment = if was_delivered && was_returned {
                "informational"
            } else if was_delivered {
                "reversal"
            } else {
                "not_a_reversal"
            };
            let entry = acc.entry(treatment).or_default();
            entry.0.insert(o.id.clone());
            entry.1 += r.amount;
        }
    }
    let out = |k: &str| {
        let (ids, amount) = acc.get(k).cloned().unwrap_or_default();
        json!({"orders": ids.len(), "amount": number(amount)})
    };
    json!({
        "reversal": out("reversal"),
        "informational": out("informational"),
        "not_a_reversal": out("not_a_reversal"),
        "dateBasis": "processedAt ?? createdAt",
        "crossoverNote": "Delivered + returned ⇒ informational only (reversal already taken via Returned Value); never-delivered ⇒ not a reversal (nothing recognised).",
    })
}

pub(crate) fn return_loss(orders: &[OrderRow], start: i64, end: i64) -> Value {
    let (mut amount, mut events, mut unavailable) = (Decimal::ZERO, 0i64, 0i64);
    for o in orders {
        if collection_kind(o.payment_option_type.as_deref()) != "online" {
            continue;
        }
        let rev = resolve_revenue_event(&o.timeline, o.dispatch_delivered_at_ms, &o.status_name);
        let ret = resolve_return(&o.timeline, rev.revenue_date_ms);
        if !ret.reverses_revenue {
            continue;
        }
        let Some(at) = ret.return_at_ms else { continue };
        if at < start || at > end {
            continue;
        }
        let row = settle_order(o, None);
        let cc = &row["courierCost"]["value"];
        let dcr = &row["deliveryChargeRetained"]["value"];
        if cc.is_null() || dcr.is_null() {
            unavailable += 1;
            continue;
        }
        events += 1;
        amount += cc.to_string().parse::<Decimal>().unwrap_or_default()
            - dcr.to_string().parse::<Decimal>().unwrap_or_default();
    }
    json!({
        "amount": number(amount), "events": events, "unavailableEvents": unavailable,
        "note": "Online return events only — COD collection is unavailable (D11), so no COD return loss is computed.",
    })
}

pub(crate) fn refund_leakage(orders: &[OrderRow], start: i64, end: i64) -> Value {
    let (mut amount, mut refunds) = (Decimal::ZERO, 0i64);
    let mut ids = HashSet::new();
    for o in orders {
        if has_delivered_ever(o) {
            continue;
        }
        for r in &o.refunds {
            if r.status != "completed" {
                continue;
            }
            let at = r.processed_at_ms.unwrap_or(r.created_at_ms);
            if at < start || at > end {
                continue;
            }
            amount += r.amount;
            refunds += 1;
            ids.insert(o.id.clone());
        }
    }
    json!({
        "amount": number(amount), "refunds": refunds, "orders": ids.len(),
        "note": "Refunds on never-delivered orders — not a revenue reversal (nothing was recognised); tracked in Fulfillment Economics.",
    })
}

pub(crate) fn delivery_coverage(orders: &[OrderRow]) -> Value {
    let (mut online, mut cod, mut unavailable) = (0i64, 0i64, 0i64);
    let mut unknown = Decimal::ZERO;
    for o in orders {
        if collection_kind(o.payment_option_type.as_deref()) == "online" {
            online += 1;
        } else {
            cod += 1;
            unavailable += 1;
            if let Some(cost) = o.shipping_cost {
                unknown += cost;
            }
        }
    }
    json!({
        "onlineOrders": online, "codOrders": cod,
        "collectionUnavailableOrders": unavailable,
        "unknownAmount": number(unknown),
    })
}
