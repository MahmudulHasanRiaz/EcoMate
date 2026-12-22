//! Product row envelope. Node: `analytics-products.service.ts`
//! envelopRow/money.
use rust_decimal::Decimal;
use serde_json::{Value, json};

use super::context::{kpi_no_data, kpi_zero, number};
use super::handlers_products::ProductInfo;
use super::products_compute::{VariantAcc, roll_up_parent};

const RETURN_INCIDENCE_LABEL: &str = "order-level incidence — never fractional";

fn money(
    amount: Decimal,
    state: &str,
    date_basis: &str,
    basis: Option<&str>,
    empty: bool,
    reason: Option<String>,
) -> Value {
    if empty {
        return kpi_no_data("no recognised orders in range");
    }
    if state == "unavailable" || state == "estimated" {
        let mut v = json!({
            "value": number(amount), "state": state,
            "reason": reason.unwrap_or_else(|| format!("{state} — see coverage")),
        });
        if let Some(b) = basis {
            v["basis"] = json!(b);
        }
        v["dateBasis"] = json!(date_basis);
        return v;
    }
    if amount.is_zero() {
        let mut v = json!({
            "value": 0, "state": "zero",
            "reason": reason.unwrap_or_else(|| "measured zero".to_string()),
        });
        if let Some(b) = basis {
            v["basis"] = json!(b);
        }
        v["dateBasis"] = json!(date_basis);
        return v;
    }
    // Node kpiOk(amount, {basis, dateBasis}) — reason dropped on ok.
    let mut v = json!({"value": number(amount), "state": "ok"});
    if let Some(b) = basis {
        v["basis"] = json!(b);
    }
    v["dateBasis"] = json!(date_basis);
    v
}

pub(crate) fn envelop_row(
    product_id: &str,
    name: &str,
    children: &[VariantAcc],
    info: Option<&ProductInfo>,
    period_days: i64,
    empty: bool,
) -> Value {
    let parent = roll_up_parent(children);
    let stock: i64 = match info {
        Some(info) if !children.is_empty() => children
            .iter()
            .map(|c| match &c.variant_id {
                Some(vid) => info
                    .variants
                    .iter()
                    .find(|(id, _, _)| id == vid)
                    .map(|(_, _, s)| *s)
                    .unwrap_or(0),
                None => info.stock,
            })
            .sum(),
        Some(info) => info.stock,
        None => 0,
    };
    let doi = if parent.units > 0 {
        Some(Decimal::from(stock * period_days) / Decimal::from(parent.units))
    } else {
        None
    };
    let movement = if parent.units == 0 && stock > 0 {
        "Dead"
    } else {
        match doi {
            None => "Fast", // units 0, stock 0 → DOI +inf in Node… see below
            Some(d) if d <= Decimal::from(30) => "Fast",
            Some(d) if d > Decimal::from(90) => "Slow",
            Some(_) => "Normal",
        }
    };
    // Node: units 0 & stock 0 → computeDOI = +Infinity → Slow.
    let movement = if parent.units == 0 && stock == 0 {
        "Slow"
    } else {
        movement
    };
    let margin = parent.margin;
    let cogs_state = if parent.uncosted_units > 0 {
        "unavailable"
    } else {
        "actual"
    };
    let db = "Delivered transition";
    json!({
        "productId": product_id,
        "name": name,
        "stock": stock,
        "movementClass": movement,
        "doi": doi.map(number),
        "lowMargin": margin.is_some_and(|m| m < Decimal::new(1, 1)),
        "gross": money(parent.gross, "actual", db, Some("direct"), empty,
            Some("own lines (combos expanded)".to_string())),
        "discounts": money(parent.discount, "actual", db, Some("direct"), empty, None),
        "returns": if !parent.return_orders.is_empty() {
            money(parent.returns, "actual", "return transition", Some("direct"), empty, None)
        } else {
            kpi_zero("no return events in range")
        },
        "netSales": money(parent.net, "actual", db, Some("direct"), empty, None),
        "units": money(Decimal::from(parent.units), "actual", db, Some("direct"), empty,
            Some("recognised units (combos via totalQuantity)".to_string())),
        "cogs": money(parent.cogs - parent.returned_cogs, cogs_state, db, Some("direct"), empty,
            Some(if cogs_state == "unavailable" {
                format!("{} unit(s) without costSnapshot — see uncosted fix-list", parent.uncosted_units)
            } else {
                "costSnapshot + frozen add-on cost (no standardCost fallback)".to_string()
            })),
        "marketing": money(parent.marketing, "actual", "order attribution (analytical dimension)",
            Some("attributed"), empty,
            Some("ProductMarketingCost per orderItemId — company total stays spend-date (§2.4)".to_string())),
        "fulfillment": money(parent.fulfillment,
            if parent.missing_shipping_cost { "unavailable" } else { "actual" },
            "recognised order cohort", Some("allocated"), empty,
            Some(if parent.missing_shipping_cost {
                "order shippingCost × lineNet ÷ orderNet — some orders lack shippingCost".to_string()
            } else {
                "order shippingCost × lineNet ÷ orderNet".to_string()
            })),
        "fees": money(parent.fees,
            if parent.missing_fee { "unavailable" } else { "actual" },
            "recognised order cohort", Some("allocated"), empty,
            Some(if parent.missing_fee {
                "order PAID fees × lineNet ÷ orderNet — some payments lack feeAmount".to_string()
            } else {
                "order PAID fees × lineNet ÷ orderNet".to_string()
            })),
        "contribution": money(parent.contribution,
            if cogs_state == "unavailable" || parent.missing_shipping_cost || parent.missing_fee {
                "unavailable"
            } else { "actual" },
            db, None, empty,
            Some("Contribution is the product bottom line — OPEX never allocated".to_string())),
        "contributionMargin": margin.map(number),
        "recognisedOrders": parent.recognised_orders.len(),
        "returnOrders": parent.return_orders.len(),
        "returnRate": match parent.return_rate {
            None => json!({"value": null, "state": "no_data",
                "reason": "no recognised orders containing this product",
                "dateBasis": "return transition"}),
            Some(r) if r.is_zero() => json!({"value": 0, "state": "zero",
                "reason": RETURN_INCIDENCE_LABEL, "dateBasis": "return transition"}),
            Some(r) => json!({"value": number(r), "state": "ok",
                "reason": RETURN_INCIDENCE_LABEL, "dateBasis": "return transition"}),
        },
        "uncostedUnits": parent.uncosted_units,
        "uncostedLines": parent.uncosted_lines,
    })
}
