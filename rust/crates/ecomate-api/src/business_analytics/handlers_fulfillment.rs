//! Fulfillment endpoint. Node: `analytics-fulfillment.service.ts`
//! settleOrder/computeFulfillment/getFulfillment. Delivery money on
//! its own axis; COD unavailable without finalized settlement.
use axum::extract::{Extension, Query, State};
use ecomate_db::with_tenant;
use rust_decimal::Decimal;
use serde_json::{Value, json};

use super::cohort::{CodSettlement, CohortMode, OrderRow, fetch_orders, load_settlements};
use super::context::{build_meta, number, resolve};
use super::dto::{FilterQuery, HandlerResult, reject_p8, validate};
use super::handlers::{BusinessAnalyticsState, read_opts, respond, tenant_uuid};
use super::metric::{collection_kind, infer_dcr, resolve_revenue_event};
use crate::tenant_middleware::TenantContext;

const PANEL_NOTE: &str = "Not part of recognised revenue — delivery money is tracked on its own axis. courierCost is the same underlying cost shown once in the P&L Fulfillment Cost line.";
const NO_COURIER_SETTLEMENT_SOURCE: &str = "no_courier_settlement_source";

fn amount(
    value: Option<Decimal>,
    state: &str,
    reason: Option<&str>,
    date_basis: Option<&str>,
) -> Value {
    let mut m = serde_json::Map::new();
    m.insert("value".into(), value.map_or(Value::Null, number));
    m.insert("state".into(), json!(state));
    if let Some(r) = reason {
        m.insert("reason".into(), json!(r));
    }
    if let Some(d) = date_basis {
        m.insert("dateBasis".into(), json!(d));
    }
    Value::Object(m)
}

pub fn settle_order(order: &OrderRow, cod: Option<&CodSettlement>) -> Value {
    let kind = collection_kind(order.payment_option_type.as_deref());
    let refunded: Decimal = order
        .refunds
        .iter()
        .filter(|r| r.status == "completed")
        .map(|r| r.amount)
        .sum();
    let refund_count = order
        .refunds
        .iter()
        .filter(|r| r.status == "completed")
        .count();
    let refund_reason = if refund_count == 0 {
        Some("no completed refunds")
    } else {
        None
    };
    let courier = match order.shipping_cost {
        None => amount(
            None,
            "unavailable",
            Some("shippingCost not recorded"),
            Some("recognised order cohort"),
        ),
        Some(v) => amount(
            Some(v),
            match order.shipping_cost_source.as_deref() {
                Some("manual") | Some("courier_invoice") => "actual",
                Some("courier_default") => "estimated",
                _ => "unavailable",
            },
            None,
            Some("recognised order cohort"),
        ),
    };
    if kind != "online" {
        if let Some(cod) = cod {
            let reason = if cod.state == "partial" {
                Some("partially settled")
            } else {
                None
            };
            let mut dcr = amount(
                cod.delivery_charge_retained,
                if cod.delivery_charge_retained.is_none() {
                    "unavailable"
                } else {
                    "actual"
                },
                if cod.delivery_charge_retained.is_none() {
                    Some("partially settled")
                } else {
                    None
                },
                None,
            );
            dcr["inference"] = json!("none");
            return json!({
                "orderId": order.id,
                "collection": kind,
                "amountCollected": amount(Some(cod.amount_collected), "actual", reason, Some("courier settlement")),
                "amountRefunded": amount(Some(refunded), "actual", refund_reason, None),
                "amountRetained": amount(Some(cod.amount_retained), "actual", reason, None),
                "deliveryChargeRetained": dcr,
                "courierCost": courier,
                "fulfillmentMargin": amount(
                    cod.fulfillment_margin,
                    if cod.fulfillment_margin.is_none() { "unavailable" } else { "actual" },
                    if cod.fulfillment_margin.is_none() { Some("partially settled") } else { None },
                    None,
                ),
            });
        }
        let mut dcr = amount(
            None,
            "unavailable",
            Some(NO_COURIER_SETTLEMENT_SOURCE),
            None,
        );
        dcr["inference"] = json!("none");
        return json!({
            "orderId": order.id,
            "collection": kind,
            "amountCollected": amount(None, "unavailable", Some(NO_COURIER_SETTLEMENT_SOURCE), None),
            "amountRefunded": amount(Some(refunded), "actual", refund_reason, None),
            "amountRetained": amount(None, "unavailable", Some(NO_COURIER_SETTLEMENT_SOURCE), None),
            "deliveryChargeRetained": dcr,
            "courierCost": courier,
            "fulfillmentMargin": amount(None, "unavailable", Some(NO_COURIER_SETTLEMENT_SOURCE), None),
        });
    }
    let collected: Decimal = order
        .payments
        .iter()
        .filter(|p| p.status == "PAID")
        .map(|p| p.amount)
        .sum();
    let retained = collected - refunded;
    let (dcr_value, inference) = infer_dcr(order.shipping_charge, refunded);
    let margin = order.shipping_cost.map(|cost| dcr_value - cost);
    let courier_state = courier["state"].as_str().unwrap_or("unavailable");
    let mut dcr = amount(
        Some(dcr_value),
        "actual",
        if inference == "none" {
            None
        } else {
            Some("shipping-refund inference — labelled, not measured")
        },
        None,
    );
    // Node reason includes the inference kind.
    if inference != "none" {
        dcr["reason"] = json!(format!(
            "shipping-refund inference ({inference}) — labelled, not measured"
        ));
    }
    dcr["inference"] = json!(inference);
    json!({
        "orderId": order.id,
        "collection": kind,
        "amountCollected": amount(Some(collected), "actual", None, Some("Payment.createdAt")),
        "amountRefunded": amount(Some(refunded), "actual", refund_reason, None),
        "amountRetained": amount(Some(retained), "actual", None, None),
        "deliveryChargeRetained": dcr,
        "courierCost": courier,
        "fulfillmentMargin": amount(
            margin,
            if margin.is_some() && courier_state != "unavailable" {
                "actual"
            } else {
                "unavailable"
            },
            if margin.is_none() {
                Some("delivery charge or courier cost unavailable")
            } else {
                None
            },
            None,
        ),
    })
}

fn dec_of(v: &Value) -> Decimal {
    use std::str::FromStr;
    if v.is_null() {
        return Decimal::ZERO;
    }
    Decimal::from_str(&v.to_string()).unwrap_or_default()
}

/// Node `computeFulfillment` totals/coverage over settled rows.
pub fn compute_fulfillment(rows: &[Value]) -> Value {
    let (mut collected, mut refunded, mut retained) = (Decimal::ZERO, Decimal::ZERO, Decimal::ZERO);
    let (mut courier_cost, mut dcr, mut margin) = (Decimal::ZERO, Decimal::ZERO, Decimal::ZERO);
    let (mut online, mut cod_orders, mut cod_settled) = (0i64, 0i64, 0i64);
    let (mut cod_settled_amount, mut unavailable, mut unknown_amount) =
        (Decimal::ZERO, 0i64, Decimal::ZERO);
    for row in rows {
        let is_online = row["collection"].as_str() == Some("online");
        if is_online {
            online += 1;
            collected += dec_of(&row["amountCollected"]["value"]);
            refunded += dec_of(&row["amountRefunded"]["value"]);
            retained += dec_of(&row["amountRetained"]["value"]);
            dcr += dec_of(&row["deliveryChargeRetained"]["value"]);
            if !row["fulfillmentMargin"]["value"].is_null() {
                margin += dec_of(&row["fulfillmentMargin"]["value"]);
            }
        } else {
            cod_orders += 1;
            let settled = !row["amountCollected"]["value"].is_null();
            if settled {
                cod_settled += 1;
                cod_settled_amount += dec_of(&row["amountCollected"]["value"]);
                collected += dec_of(&row["amountCollected"]["value"]);
                retained += dec_of(&row["amountRetained"]["value"]);
                dcr += dec_of(&row["deliveryChargeRetained"]["value"]);
                if !row["fulfillmentMargin"]["value"].is_null() {
                    margin += dec_of(&row["fulfillmentMargin"]["value"]);
                }
            } else {
                unavailable += 1;
            }
            refunded += dec_of(&row["amountRefunded"]["value"]);
        }
        if !row["courierCost"]["value"].is_null() {
            courier_cost += dec_of(&row["courierCost"]["value"]);
            if !is_online && row["amountCollected"]["value"].is_null() {
                unknown_amount += dec_of(&row["courierCost"]["value"]);
            }
        }
    }
    let unsettled = cod_orders - cod_settled;
    json!({
        "rows": rows,
        "totals": {
            "collected": number(collected),
            "refunded": number(refunded),
            "retained": number(retained),
            "courierCost": number(courier_cost),
            "deliveryChargeRetained": number(dcr),
            "fulfillmentMargin": number(margin),
        },
        "coverage": {
            "onlineOrders": online,
            "codOrders": cod_orders,
            "codSettled": cod_settled,
            "codSettledAmount": number(cod_settled_amount),
            "codUnsettled": unsettled,
            "collectionUnavailableOrders": unavailable,
            "unknownAmount": number(unknown_amount),
        },
        "gapBanner": {
            "codOrders": cod_orders,
            "courierCost": number(unknown_amount),
            "message": if unsettled > 0 {
                format!("COD settlement data is not captured for {unsettled} order(s). Collection, retained amount and fulfillment margin are unavailable for these (৳{} courier cost). A courier settlement import will supply this.", number(unknown_amount))
            } else if cod_orders > 0 {
                format!("All {cod_settled} COD order(s) are settled from courier invoices.")
            } else {
                "All orders in scope have confirmed collection.".to_string()
            },
        },
        "panelNote": PANEL_NOTE,
    })
}

/// GET /api/business-analytics/fulfillment
pub async fn fulfillment(
    State(state): State<BusinessAnalyticsState>,
    ctx_ext: Option<Extension<TenantContext>>,
    Query(q): Query<FilterQuery>,
) -> HandlerResult {
    validate(&q)?;
    reject_p8(&q)?;
    let tenant_id = tenant_uuid(&ctx_ext)?;
    let ctx = resolve(&q)?;
    let (start, end) = (ctx.range.start_ms, ctx.range.end_ms);
    let data = with_tenant(&state.db, tenant_id, read_opts(), |conn| {
        let q = q.clone();
        Box::pin(async move {
            let orders =
                fetch_orders(conn, tenant_id, &q, CohortMode::Recognised, start, end).await?;
            let cohort: Vec<OrderRow> = orders
                .into_iter()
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
                .collect();
            let cod_orders: Vec<OrderRow> = cohort
                .iter()
                .filter(|o| o.payment_option_type.as_deref() == Some("CASH_ON_DELIVERY"))
                .cloned()
                .collect();
            let settlements = load_settlements(conn, tenant_id, &cod_orders).await?;
            let rows: Vec<Value> = cohort
                .iter()
                .map(|o| settle_order(o, settlements.get(&o.id)))
                .collect();
            Ok::<_, super::dto::ApiError>(compute_fulfillment(&rows))
        })
    })
    .await?;
    let unavailable = data["coverage"]["collectionUnavailableOrders"]
        .as_i64()
        .unwrap_or(0);
    let meta = build_meta(
        &ctx,
        &q,
        json!({"delivery": data["coverage"]}),
        if unavailable > 0 {
            "unavailable"
        } else {
            "actual"
        },
        json!({}),
        "recognised order cohort (Delivered transition; dispatch fallback); per-row sums are per-order lifetime",
    );
    respond(data, meta)
}
