//! P&L ladder compute + envelope. Node: `analytics-pnl.service.ts`
//! computePnl/envelop/money/cogsGapReason/ladderGapReason.
//! Exact Decimal throughout (Node float divergences reported).
use rust_decimal::Decimal;
use serde_json::{Value, json};
use std::collections::HashMap;

use super::cohort::{CashPayment, CodSettlement, OrderRow};
use super::context::number;
use super::metric::{
    allocate_discount, cogs_line_state, collection_kind, customer_key, derive_history,
    fulfillment_cost_state, infer_dcr, marketing_period_cost, resolve_partial, resolve_return,
    resolve_revenue_event, segment_of,
};
pub use super::pnl_envelop::envelop;
use super::return_impact::{compute_received_return_impact, received_return_quantities};

#[derive(Default)]
pub struct PnlResult {
    pub recognised_orders: i64,
    pub gross: Decimal,
    pub discounts: Decimal,
    pub returns: Decimal,
    pub returns_received: Decimal,
    pub returns_partial: Decimal,
    pub refunds_reversal: Decimal,
    pub informational_refunds: Decimal,
    pub return_events: i64,
    pub return_received_events: i64,
    pub return_received_undated: i64,
    pub partial_orders: i64,
    pub partial_gross: Decimal,
    pub partial_net: Decimal,
    pub net_sales: Decimal,
    pub cogs: Decimal,
    pub cogs_state: &'static str,
    pub cost_not_set_units: i64,
    pub cost_not_set_amount: Decimal,
    pub cost_not_set_lines: i64,
    pub returned_cogs: Decimal,
    pub damaged_cogs: Decimal,
    pub gross_profit: Decimal,
    pub fulfillment: Decimal,
    pub fulfillment_state: &'static str,
    pub fees: Decimal,
    pub fees_state: &'static str,
    pub marketing_amount: Decimal,
    pub marketing_state: &'static str,
    pub contribution: Decimal,
    pub opex: Decimal,
    pub operating_profit: Decimal,
    pub net_profit: Decimal,
    pub coverage: Value,
    pub bridge: Value,
    pub lenses_booked: Decimal,
    pub lenses_cash: Decimal,
    pub strip: Value,
    pub marketing_dated_rows: i64,
    pub marketing_undated_rows: i64,
    pub marketing_dated_amount: Decimal,
    pub marketing_undated_amount: Decimal,
    // gap-reason inputs
    pub cogs_unavailable_units: i64,
    pub cogs_unavailable_items: i64,
    pub ship_unavailable: i64,
    pub ship_estimated: i64,
    pub fees_without: i64,
}

fn in_range(at: Option<i64>, start: i64, end: i64) -> bool {
    at.is_some_and(|at| at >= start && at <= end)
}

/// Apply customerSegment derived filter (Node buildReportFromInputs).
pub fn segment_filter(
    orders: Vec<OrderRow>,
    segment: Option<&str>,
    range_start_ms: i64,
) -> Vec<OrderRow> {
    let Some(segment) = segment else {
        return orders;
    };
    let events: Vec<(String, i64)> = orders
        .iter()
        .filter_map(|o| {
            let rev =
                resolve_revenue_event(&o.timeline, o.dispatch_delivered_at_ms, &o.status_name);
            if rev.recognised {
                rev.revenue_date_ms.map(|at| {
                    (
                        customer_key(
                            o.customer_id.as_deref(),
                            o.customer_phone.as_deref(),
                            o.guest_phone.as_deref(),
                        ),
                        at,
                    )
                })
            } else {
                None
            }
        })
        .collect();
    let history = derive_history(&events);
    orders
        .into_iter()
        .filter(|o| {
            segment_of(
                &customer_key(
                    o.customer_id.as_deref(),
                    o.customer_phone.as_deref(),
                    o.guest_phone.as_deref(),
                ),
                range_start_ms,
                &history,
            ) == segment
        })
        .collect()
}

#[allow(clippy::too_many_arguments)]
pub fn compute_pnl(
    orders: &[OrderRow],
    booked: &[(i64, Decimal)],
    cash: &[CashPayment],
    consumptions: &[(Decimal, Option<i64>)],
    expenses: &[(Decimal, Decimal, i64)],
    settlements: &HashMap<String, CodSettlement>,
    start_ms: i64,
    end_ms: i64,
) -> PnlResult {
    let mut r = PnlResult::default();
    let (mut cogs, mut returned_cogs, mut damaged) = (Decimal::ZERO, Decimal::ZERO, Decimal::ZERO);
    let (mut actual_units, mut estimated_units) = (0i64, 0i64);
    let (mut ship_actual, mut ship_estimated, mut ship_unavailable) = (0i64, 0i64, 0i64);
    let (mut paid_payments, mut with_fee, mut without_fee) = (0i64, 0i64, 0i64);
    let mut fees_state = "actual";
    let (mut dcr, mut excluded_cod_shipping) = (Decimal::ZERO, Decimal::ZERO);
    let (mut cod_recognised, mut cod_settled, mut cod_unsettled) = (0i64, 0i64, 0i64);
    let (mut online_recognised, mut inferences) = (0i64, 0i64);
    let (mut date_timeline, mut date_dispatch, mut undated) = (0i64, 0i64, 0i64);
    let (mut delivered_in_range, mut in_fulfilment, mut not_yet) = (0i64, 0i64, 0i64);

    for order in orders {
        let rev = resolve_revenue_event(
            &order.timeline,
            order.dispatch_delivered_at_ms,
            &order.status_name,
        );
        if rev.undated_delivery {
            undated += 1;
        }
        let ret = resolve_return(&order.timeline, rev.revenue_date_ms);
        let (partial_recognised, partial_at) = resolve_partial(&order.status_name, &order.timeline);
        let revenue_date = if rev.recognised {
            rev.revenue_date_ms
        } else {
            partial_at
        };
        let recognised_ever = rev.recognised || partial_recognised;
        let in_cohort = recognised_ever && in_range(revenue_date, start_ms, end_ms);
        let line_grosses = order.line_grosses();
        let gross_sum: Decimal = line_grosses.iter().sum();
        let allocated = allocate_discount(&line_grosses, order.effective_discount());
        let line_nets: Vec<Decimal> = allocated.iter().map(|(_, net)| *net).collect();

        if rev.recognised {
            if ret.reverses_revenue && in_range(ret.return_at_ms, start_ms, end_ms) {
                r.return_events += 1;
                r.returns += line_nets.iter().sum::<Decimal>();
                for item in &order.items {
                    if let Some(cost) = item.cost_snapshot {
                        returned_cogs += cost * Decimal::from(item.quantity);
                    }
                    returned_cogs += item.addon_cost_amount;
                }
            }
            let was_returned = ret.reverses_revenue && ret.return_at_ms.is_some();
            for refund in &order.refunds {
                if refund.status != "completed" {
                    continue;
                }
                let at = refund.processed_at_ms.unwrap_or(refund.created_at_ms);
                if !in_range(Some(at), start_ms, end_ms) {
                    continue;
                }
                if was_returned {
                    r.informational_refunds += refund.amount;
                } else {
                    r.refunds_reversal += refund.amount;
                }
            }
        } else {
            for refund in &order.refunds {
                if refund.status != "completed" {
                    continue;
                }
                let at = refund.processed_at_ms.unwrap_or(refund.created_at_ms);
                if in_range(Some(at), start_ms, end_ms) {
                    r.informational_refunds += refund.amount;
                }
            }
        }

        if recognised_ever && !order.returns.is_empty() {
            let impact = compute_received_return_impact(
                &order.returns,
                &order.return_match_items(),
                (start_ms, end_ms),
            );
            if rev.recognised && !partial_recognised && !ret.reverses_revenue {
                r.returns += impact.value;
                r.returns_received += impact.value;
                returned_cogs += impact.cogs_reversal;
                r.return_received_events += impact.events;
                r.return_received_undated += impact.undated_events;
            }
            if partial_recognised
                || (ret.reverses_revenue && in_range(ret.return_at_ms, start_ms, end_ms))
            {
                damaged += impact.receive_damage_cost;
            }
            damaged += impact.later_damage_expense;
        }

        if !in_cohort {
            if !recognised_ever && !rev.undated_delivery && order.status_name != "Cancelled" {
                in_fulfilment += 1;
            }
            if order.created_at_ms >= start_ms && order.created_at_ms <= end_ms && !recognised_ever
            {
                not_yet += 1;
            }
            continue;
        }

        r.recognised_orders += 1;
        if partial_recognised {
            date_timeline += 1;
        } else {
            match rev.source {
                Some("timeline") => date_timeline += 1,
                Some("dispatch") => date_dispatch += 1,
                _ => {}
            }
        }
        let delivered_transition = super::metric::timeline_entries(&order.timeline)
            .iter()
            .any(|(s, at)| s == "Delivered" && in_range(*at, start_ms, end_ms));
        if delivered_transition {
            delivered_in_range += 1;
        }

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
                r.returns_partial += item.price * Decimal::from(item.quantity - kept)
                    + item.addon_amount * (Decimal::ONE - share);
                cogs += item.addon_cost_amount * share;
                if item.cost_type.as_deref() == Some("not_set")
                    && let Some(cost) = item.cost_snapshot
                {
                    cogs += cost * Decimal::from(kept);
                    r.cost_not_set_units += kept;
                    r.cost_not_set_amount += cost * Decimal::from(kept);
                    r.cost_not_set_lines += 1;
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
                        cogs += cost * Decimal::from(kept);
                        if state == "actual" {
                            actual_units += kept;
                        } else {
                            estimated_units += kept;
                        }
                    }
                    None => {
                        r.cogs_unavailable_units += kept;
                        r.cogs_unavailable_items += 1;
                    }
                }
            }
            r.gross += kept_gross;
            r.discounts += kept_gross - kept_net;
            r.partial_orders += 1;
            r.partial_gross += kept_gross;
            r.partial_net += kept_net;
        } else {
            r.gross += gross_sum;
            r.discounts += allocated.iter().map(|(a, _)| *a).sum::<Decimal>();
            for item in &order.items {
                cogs += item.addon_cost_amount;
                if item.cost_type.as_deref() == Some("not_set")
                    && let Some(cost) = item.cost_snapshot
                {
                    cogs += cost * Decimal::from(item.quantity);
                    r.cost_not_set_units += item.quantity;
                    r.cost_not_set_amount += cost * Decimal::from(item.quantity);
                    r.cost_not_set_lines += 1;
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
                        cogs += cost * Decimal::from(item.quantity);
                        if state == "actual" {
                            actual_units += item.quantity;
                        } else {
                            estimated_units += item.quantity;
                        }
                    }
                    None => {
                        r.cogs_unavailable_units += item.quantity;
                        r.cogs_unavailable_items += 1;
                    }
                }
            }
        }

        let ship_state =
            fulfillment_cost_state(order.shipping_cost, order.shipping_cost_source.as_deref());
        r.fulfillment += order.shipping_cost.unwrap_or_default();
        match ship_state {
            "actual" => ship_actual += 1,
            "estimated" => ship_estimated += 1,
            _ => ship_unavailable += 1,
        }

        for payment in &order.payments {
            if payment.status != "PAID" {
                continue;
            }
            paid_payments += 1;
            match payment.fee_amount {
                Some(fee) => {
                    r.fees += fee;
                    with_fee += 1;
                }
                None => {
                    without_fee += 1;
                    fees_state = "unavailable";
                }
            }
        }

        if collection_kind(order.payment_option_type.as_deref()) == "online" {
            online_recognised += 1;
            let refund_total: Decimal = order
                .refunds
                .iter()
                .filter(|x| x.status == "completed")
                .map(|x| x.amount)
                .sum();
            let (retained, inference) = infer_dcr(order.shipping_charge, refund_total);
            dcr += retained;
            if inference != "none" {
                inferences += 1;
            }
        } else {
            cod_recognised += 1;
            let retained = settlements
                .get(&order.id)
                .filter(|s| s.state == "actual")
                .and_then(|s| s.delivery_charge_retained);
            match retained {
                Some(v) => {
                    dcr += v;
                    cod_settled += 1;
                }
                None => {
                    cod_unsettled += 1;
                    excluded_cod_shipping += order.shipping_charge;
                }
            }
        }
    }

    r.net_sales = r.gross - r.discounts - r.returns - r.refunds_reversal;
    r.returned_cogs = returned_cogs;
    r.damaged_cogs = damaged;
    r.cogs = cogs - returned_cogs + damaged;
    r.gross_profit = r.net_sales - r.cogs;
    r.cogs_state = if r.cogs_unavailable_units > 0 {
        "unavailable"
    } else if estimated_units > 0 {
        "estimated"
    } else {
        "actual"
    };
    r.fulfillment_state = if ship_unavailable > 0 {
        "unavailable"
    } else if ship_estimated > 0 {
        "estimated"
    } else {
        "actual"
    };
    r.fees_state = fees_state;
    r.ship_unavailable = ship_unavailable;
    r.ship_estimated = ship_estimated;
    r.fees_without = without_fee;

    let marketing = marketing_period_cost(consumptions, start_ms, end_ms);
    r.marketing_amount = marketing.total;
    r.marketing_state = marketing.state;
    r.marketing_dated_rows = marketing.dated_rows;
    r.marketing_undated_rows = marketing.undated_rows;
    r.marketing_dated_amount = marketing.dated_amount;
    r.marketing_undated_amount = marketing.undated_amount;

    r.opex = expenses
        .iter()
        .filter(|(_, _, at)| *at >= start_ms && *at <= end_ms)
        .map(|(amount, tax, _)| *amount + *tax)
        .sum();
    r.contribution = r.net_sales - r.cogs - r.fulfillment - r.fees - r.marketing_amount;
    let tbc = r.contribution + dcr;
    r.operating_profit = tbc - r.opex;
    r.net_profit = tbc - r.opex;

    // Booked count/amount share ONE in-range predicate. Callers
    // differ: pnl passes fetch_booked (already range-bound) while
    // sales passes ALL orders — counting booked.len() made the
    // strip say "Booked 34" beside "Booked Orders 0" in range.
    let booked_in_range = booked
        .iter()
        .filter(|(at, _)| *at >= start_ms && *at <= end_ms)
        .count();
    r.lenses_booked = booked
        .iter()
        .filter(|(at, _)| *at >= start_ms && *at <= end_ms)
        .map(|(_, total)| *total)
        .sum();
    r.lenses_cash = cash
        .iter()
        .filter(|p| p.status == "PAID" && p.created_at_ms >= start_ms && p.created_at_ms <= end_ms)
        .map(|p| p.amount)
        .sum();

    let total_units = actual_units + estimated_units + r.cogs_unavailable_units;
    let pct = |part: i64| {
        if total_units > 0 {
            number(Decimal::from(part) / Decimal::from(total_units) * Decimal::from(100))
        } else {
            json!(0)
        }
    };
    r.coverage = json!({
        "cogs": {
            "actualPct": if total_units > 0 { pct(actual_units) } else { json!(100) },
            "estimatedPct": pct(estimated_units),
            "unavailableUnits": r.cogs_unavailable_units,
            "unavailableItems": r.cogs_unavailable_items,
        },
        "shipping": {
            "actualOrders": ship_actual,
            "estimatedOrders": ship_estimated,
            "unavailableOrders": ship_unavailable,
        },
        "fees": {"paidPayments": paid_payments, "withFee": with_fee, "withoutFee": without_fee},
        "marketing": {
            "datedRows": marketing.dated_rows,
            "undatedRows": marketing.undated_rows,
            "datedAmount": number(marketing.dated_amount),
            "undatedAmount": number(marketing.undated_amount),
        },
        "delivery": {
            "onlineOrders": online_recognised,
            "codOrders": cod_recognised,
            "collectionUnavailableOrders": cod_unsettled,
        },
    });
    r.bridge = json!({
        "contributionProfit": number(r.contribution),
        "deliveryChargeRetained": number(dcr),
        "deliveryChargeRetainedState": if cod_unsettled > 0 { "unavailable" } else { "actual" },
        "fulfillmentMargin": number(dcr - r.fulfillment),
        "totalBusinessContribution": number(tbc),
        "operatingProfit": number(r.operating_profit),
        "netProfit": number(r.net_profit),
        "operands": ["contributionProfit", "deliveryChargeRetained"],
        "codRecognisedOrders": cod_recognised,
        "codSettledOrders": cod_settled,
        "codUnsettledOrders": cod_unsettled,
        "excludedCodShippingCharge": number(excluded_cod_shipping),
        "shippingRefundInferences": inferences,
    });
    r.strip = json!({
        "bookedOrders": booked_in_range,
        "bookedAmount": number(r.lenses_booked),
        "recognised": r.recognised_orders,
        "inFulfilment": in_fulfilment,
        "delivered": delivered_in_range,
        "notYetRecognised": not_yet,
        "recognitionRate": if booked_in_range == 0 {
            Value::Null
        } else {
            number(Decimal::from(r.recognised_orders) / Decimal::from(booked_in_range as i64))
        },
        "dateSourceMix": {"timeline": date_timeline, "dispatch": date_dispatch},
        "undatedDeliveries": undated,
    });
    r
}
