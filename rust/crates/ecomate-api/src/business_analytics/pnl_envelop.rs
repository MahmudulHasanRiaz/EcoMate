//! P&L envelope. Node: `analytics-pnl.service.ts` envelop/money.
use rust_decimal::Decimal;
use serde_json::{Value, json};

use super::context::{
    Ctx, build_meta, kpi_no_data, kpi_not_applicable, kpi_ok_date_basis, kpi_zero, ladder_state,
    number,
};
use super::dto::FilterQuery;
use super::pnl::PnlResult;

fn margin(profit: Decimal, net_sales: Decimal) -> Value {
    if net_sales > Decimal::ZERO {
        number(profit / net_sales)
    } else {
        Value::Null
    }
}

fn cogs_gap_reason(r: &PnlResult) -> String {
    if r.cogs_unavailable_units > 0 {
        format!(
            "cost missing on {} unit(s) in {} line(s)",
            r.cogs_unavailable_units, r.cogs_unavailable_items
        )
    } else if r.cogs_state == "estimated" {
        "some line costs are estimated, not actual".into()
    } else {
        String::new()
    }
}

fn ladder_gap_reason(r: &PnlResult, ladder: &str) -> String {
    let mut gaps = Vec::new();
    let cogs_gap = cogs_gap_reason(r);
    if !cogs_gap.is_empty() {
        gaps.push(cogs_gap);
    }
    if r.ship_unavailable > 0 {
        gaps.push(format!(
            "shipping cost missing on {} recognised order(s)",
            r.ship_unavailable
        ));
    } else if r.fulfillment_state == "estimated" {
        gaps.push(format!(
            "shipping cost estimated on {} order(s)",
            r.ship_estimated
        ));
    }
    if r.fees_without > 0 {
        gaps.push(format!(
            "gateway fee missing on {} paid payment(s)",
            r.fees_without
        ));
    }
    if r.marketing_undated_rows > 0 {
        gaps.push(format!(
            "{} marketing consumption(s) missing spendDate",
            r.marketing_undated_rows
        ));
    }
    if gaps.is_empty() {
        if ladder == "estimated" {
            "estimated — see coverage".into()
        } else {
            "ladder inputs incomplete — see coverage".into()
        }
    } else {
        gaps.join("; ")
    }
}

/// Node `money()` envelope for a ladder line.
fn money(
    amount: Decimal,
    state: &str,
    date_basis: &str,
    empty: bool,
    reason: Option<&str>,
) -> Value {
    if empty {
        return kpi_no_data("no recognised orders in range");
    }
    match state {
        "unavailable" => json!({
            "value": number(amount), "state": "unavailable",
            "reason": reason.unwrap_or("unavailable — see coverage"),
            "dateBasis": date_basis,
        }),
        "estimated" => json!({
            "value": number(amount), "state": "estimated",
            "reason": reason.unwrap_or("estimated — see coverage"),
            "dateBasis": date_basis,
        }),
        "not_applicable" => kpi_not_applicable(reason.unwrap_or("no data source exists")),
        _ => {
            if amount.is_zero() {
                kpi_zero(reason.unwrap_or("measured zero"))
            } else {
                kpi_ok_date_basis(number(amount), date_basis)
            }
        }
    }
}

/// Node `envelop` -> {data, meta}.
pub fn envelop(r: &PnlResult, ctx: &Ctx, q: &FilterQuery) -> Value {
    let empty = r.recognised_orders == 0;
    let ladder = ladder_state(&[
        "actual",
        r.cogs_state,
        r.fulfillment_state,
        r.fees_state,
        r.marketing_state,
        "actual",
        "not_applicable",
    ]);
    let ladder_reason = ladder_gap_reason(r, ladder);
    let profit_state = match ladder {
        "actual" => "actual",
        "estimated" => "estimated",
        _ => "unavailable",
    };
    let mut bridge = r.bridge.clone();
    let dcr_unavailable = bridge["deliveryChargeRetainedState"].as_str() == Some("unavailable");
    bridge["state"] = json!(if dcr_unavailable || ladder == "unavailable" {
        "unavailable"
    } else if ladder == "estimated" {
        "estimated"
    } else {
        "ok"
    });
    let cogs_reason = cogs_gap_reason(r);
    let data = json!({
        "lines": {
            "grossSales": money(r.gross, "actual", "Delivered transition", empty, None),
            "discounts": money(r.discounts, "actual", "Delivered transition", empty, None),
            "returns": if r.return_events > 0 || r.returns > Decimal::ZERO {
                money(r.returns, "actual", "return transition / received return receipt", empty, None)
            } else {
                kpi_zero("no return events in range")
            },
            "refundsReversal": if r.refunds_reversal > Decimal::ZERO {
                money(r.refunds_reversal, "actual", "processedAt ?? createdAt", empty, None)
            } else {
                kpi_zero("no reversal refunds in range")
            },
            "netSales": money(r.net_sales, "actual", "Delivered transition", empty, None),
            "cogs": money(r.cogs, r.cogs_state, "Delivered transition", empty, Some("costSnapshot coverage")),
            "grossProfit": money(
                r.gross_profit, r.cogs_state, "Delivered transition", empty,
                Some(if r.cogs_state == "actual" { "" } else { &cogs_reason }),
            ),
            "fulfillmentCost": money(r.fulfillment, r.fulfillment_state, "recognised order cohort", empty, Some("shippingCost source coverage")),
            "paymentFees": money(r.fees, r.fees_state, "recognised order cohort", empty, Some("feeAmount coverage")),
            "marketingCost": if r.marketing_state == "unavailable" {
                json!({
                    "value": number(r.marketing_amount), "state": "unavailable",
                    "reason": format!("{} consumption(s) missing spendDate (৳{})",
                        r.marketing_undated_rows, number(r.marketing_undated_amount)),
                    "dateBasis": "spendDate only",
                })
            } else {
                money(r.marketing_amount, "actual", "spendDate only", empty, None)
            },
            "contributionProfit": money(r.contribution, profit_state, "Delivered transition", empty, Some(&ladder_reason)),
            "operatingExpenses": money(r.opex, "actual", "expenseDate", empty, None),
            "operatingProfit": money(r.operating_profit, profit_state, "Delivered transition", empty, Some(&ladder_reason)),
            "otherCosts": kpi_not_applicable("no data source exists"),
            "netProfit": if empty {
                kpi_no_data("no recognised orders in range")
            } else if ladder == "actual" {
                kpi_ok_date_basis(number(r.net_profit), "Delivered transition")
            } else {
                json!({
                    "value": number(r.net_profit), "state": ladder,
                    "reason": ladder_reason, "dateBasis": "Delivered transition",
                })
            },
        },
        "margins": {
            "gross": margin(r.gross_profit, r.net_sales),
            "contribution": margin(r.contribution, r.net_sales),
            "operating": margin(r.operating_profit, r.net_sales),
            "net": margin(r.net_profit, r.net_sales),
        },
        "costNotSet": {
            "units": r.cost_not_set_units,
            "amount": number(r.cost_not_set_amount),
            "lines": r.cost_not_set_lines,
        },
        "bridge": bridge,
        "lenses": {
            "booked": kpi_ok_date_basis(number(r.lenses_booked), "Order.createdAt"),
            "recognised": if empty {
                kpi_no_data("no recognised orders in range")
            } else {
                kpi_ok_date_basis(number(r.net_sales), "Delivered transition")
            },
            "cashCollected": kpi_ok_date_basis(number(r.lenses_cash), "Payment.createdAt"),
        },
        "strip": r.strip,
        "coverage": r.coverage,
        "marketing": {
            "datedRows": r.marketing_dated_rows,
            "undatedRows": r.marketing_undated_rows,
            "datedAmount": number(r.marketing_dated_amount),
            "undatedAmount": number(r.marketing_undated_amount),
            "estimatedReference": if r.marketing_undated_rows > 0 {
                json!({
                    "label": "consumptions missing spendDate — reference only, not a financial period date",
                    "excludedFromTotal": true,
                })
            } else {
                Value::Null
            },
        },
    });
    let meta = build_meta(
        ctx,
        q,
        r.coverage.clone(),
        ladder,
        json!({
            "vipMinLifetimeRecognisedOrders": 5,
            "movementFastDoiMax": 30,
            "movementSlowDoiMin": 90,
        }),
        "revenue-date (Delivered/Partial); returns receivedAt; refunds processedAt; marketing spendDate; expenses expenseDate",
    );
    json!({"data": data, "meta": meta})
}
