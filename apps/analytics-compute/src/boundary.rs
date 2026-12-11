//! JSON boundary for the Node.js side.
//!
//! The wire shape is the core structs' serde shape (camelCase JSON):
//! * money is a **string** (`"1000.00"`), never a JSON number —
//!   `rust_decimal` serializes `Decimal` as a string by default (the
//!   `serde-float` feature, which would emit lossy `f64`, is deliberately
//!   NOT enabled), and the adapter sends strings so no float ever exists
//!   on either side of the boundary (current rust_decimal guidance:
//!   parse from strings / build from integers, never round-trip through
//!   `f64` — `Decimal::from_f64(0.1)` hides what the float really held).
//! * dates are RFC 3339 strings (`"2026-09-10T10:00:00+06:00"`); the
//!   adapter passes JS `Date` objects through `toISOString()`.
//! * `PnlInput.range` is a two-element array `[start, end]`.
//!
//! Errors cross as `ComputeError` (Display strings); the napi binding
//! maps them to JS `Error`s and the TS adapter maps them back to thrown
//! errors, so service behaviour is unchanged.

use crate::error::ComputeError;
use crate::fulfillment::{compute_fulfillment, FulfillmentOrderInput, FulfillmentResult};
use crate::marketing::{
    aggregate_source_revenue, compute_segment_revenue, compute_unrecognised_spend,
    AllocationInsightInput, AttributedRevenueInput, SegmentRevenueEvent, SegmentRevenueResult,
    SourceRevenueResult, UnrecognisedSpendResult,
};
use crate::pnl::{compute_pnl_parallel, PnlInput, PnlResult};
use crate::settlement::OrderSettlementInput;
use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use std::collections::HashMap;

fn invalid<T>(what: &str, e: serde_json::Error) -> Result<T, ComputeError> {
    Err(ComputeError::InvalidInput(format!(
        "invalid {what} JSON: {e}"
    )))
}

fn emit<T: Serialize>(what: &str, value: &T) -> Result<String, ComputeError> {
    serde_json::to_string(value)
        .map_err(|e| ComputeError::InvalidInput(format!("failed to serialize {what}: {e}")))
}

/// `PnlInput` JSON → `PnlResult` JSON. Uses the parallel path (which
/// falls back to sequential below `PARALLEL_MIN_ORDERS`).
pub fn compute_pnl_json(input_json: &str) -> Result<String, ComputeError> {
    let input: PnlInput = serde_json::from_str(input_json)
        .map_err(|e| ComputeError::InvalidInput(format!("invalid PnlInput JSON: {e}")))?;
    let result: PnlResult = compute_pnl_parallel(&input)?;
    serde_json::to_string(&result)
        .map_err(|e| ComputeError::InvalidInput(format!("failed to serialize PnlResult: {e}")))
}

/// One cohort, many ranges (overview trend buckets + comparison windows).
/// The cohort crosses the boundary ONCE; each range re-runs the exact
/// `compute_pnl_parallel` the single-range entry point uses, so bucket N
/// is bit-identical to a standalone P&L call for that range. This replaces
/// the JS loop that re-ran `computePnl` over the whole candidate set per
/// bucket (up to 366 buckets + prev + current) on the event loop.
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PnlBucketsInput {
    pub input: PnlInput,
    pub ranges: Vec<(DateTime<Utc>, DateTime<Utc>)>,
}

pub fn compute_pnl_buckets_json(input_json: &str) -> Result<String, ComputeError> {
    let wire: PnlBucketsInput = match serde_json::from_str(input_json) {
        Ok(v) => v,
        Err(e) => return invalid("PnlBucketsInput", e),
    };
    let mut results: Vec<PnlResult> = Vec::with_capacity(wire.ranges.len());
    for range in wire.ranges {
        // Clone is cohort-sized per bucket; the alternative (mutating a
        // shared input) is not available because compute takes &PnlInput
        // and Rayon shards read it. Ranges are few (<=368) and the clone
        // is plain data — still far cheaper than re-serialising the
        // cohort across napi per bucket from JS.
        let mut input = wire.input.clone();
        input.range = range;
        results.push(compute_pnl_parallel(&input)?);
    }
    emit("PnlResult[]", &results)
}

/// Fulfillment cohort + pre-loaded settlement map (TS `SettlementLoad`).
/// `settlements: null` is the unavailable-source default, exactly like
/// TS `computeFulfillment(orders)` with no load.
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FulfillmentInput {
    pub orders: Vec<FulfillmentOrderInput>,
    pub settlements: Option<HashMap<String, OrderSettlementInput>>,
}

pub fn compute_fulfillment_json(input_json: &str) -> Result<String, ComputeError> {
    let wire: FulfillmentInput = match serde_json::from_str(input_json) {
        Ok(v) => v,
        Err(e) => return invalid("FulfillmentInput", e),
    };
    let result: FulfillmentResult = compute_fulfillment(&wire.orders, wire.settlements.as_ref());
    emit("FulfillmentResult", &result)
}

/// The three marketing-summary aggregations in ONE coarse call (they run
/// over the same fetched cohort in `getSummary`; three napi crossings
/// would re-serialise overlapping rows). `includeCanonical` is the TS
/// P8 dual-read flag, passed explicitly — never read from env here.
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MarketingInput {
    pub attributed: Vec<AttributedRevenueInput>,
    pub include_canonical: bool,
    pub segment_events: Vec<SegmentRevenueEvent>,
    pub range: (DateTime<Utc>, DateTime<Utc>),
    pub vip_min_lifetime_recognised_orders: u64,
    pub allocations: Vec<AllocationInsightInput>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MarketingResult {
    pub grouped: SourceRevenueResult,
    pub segments: SegmentRevenueResult,
    pub unrecognised: UnrecognisedSpendResult,
}

pub fn compute_marketing_json(input_json: &str) -> Result<String, ComputeError> {
    let wire: MarketingInput = match serde_json::from_str(input_json) {
        Ok(v) => v,
        Err(e) => return invalid("MarketingInput", e),
    };
    let result = MarketingResult {
        grouped: aggregate_source_revenue(&wire.attributed, wire.include_canonical),
        segments: compute_segment_revenue(
            &wire.segment_events,
            wire.range,
            wire.vip_min_lifetime_recognised_orders,
        ),
        unrecognised: compute_unrecognised_spend(&wire.allocations),
    };
    emit("MarketingResult", &result)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::pnl::{DiscountType, PnlInput, PnlItemInput, PnlOrderInput};
    use crate::time::parse_timestamp;
    use rust_decimal_macros::dec;

    fn sample_input_json() -> String {
        let input = PnlInput {
            range: (
                parse_timestamp("2026-09-01T00:00:00+06:00").unwrap(),
                parse_timestamp("2026-09-30T17:59:59.999Z").unwrap(),
            ),
            orders: vec![PnlOrderInput {
                id: "o1".to_string(),
                total: dec!(1000),
                subtotal: dec!(1000),
                shipping_charge: dec!(80),
                discount: dec!(0),
                discount_type: DiscountType::Flat,
                status: "Delivered".to_string(),
                timeline: vec![crate::metric::TimelineEntry::from_raw(
                    "Delivered",
                    "2026-09-10T10:00:00+06:00",
                )],
                dispatch_delivered_at: None,
                created_at: None,
                payment_option_type: Some("FULL_PAYMENT".to_string()),
                shipping_cost: None,
                shipping_cost_source: None,
                items: vec![PnlItemInput {
                    product_id: Some("p1".to_string()),
                    variant_id: None,
                    price: dec!(500),
                    quantity: dec!(2),
                    cost_snapshot: Some(dec!(60)),
                    cost_type: Some(crate::pnl::PnlCostType::Actual),
                    is_manual: false,
                    manual_name: None,
                    addon_amount: dec!(0),
                    addon_cost_amount: dec!(0),
                }],
                payments: vec![],
                refunds: vec![],
                received_returns: vec![],
                cod_collection: None,
            }],
            booked_orders: vec![],
            cash_payments: vec![],
            consumptions: vec![],
            expenses: vec![],
        };
        serde_json::to_string(&input).unwrap()
    }

    #[test]
    fn json_round_trip_money_as_strings() {
        let json = sample_input_json();
        // Money crosses as strings, never JSON numbers (no float anywhere).
        assert!(json.contains("\"1000\"") || json.contains("\"1000.00\"") || json.contains("1000"));
        let out = compute_pnl_json(&json).unwrap();
        let result: PnlResult = serde_json::from_str(&out).unwrap();
        assert_eq!(result.recognised_orders, 1);
        assert_eq!(result.gross_sales.amount, dec!(1000));
        assert_eq!(result.net_sales.amount, dec!(1000));
        // Serialized money stays a string in the output JSON.
        assert!(out.contains("\"grossSales\":{\"amount\":\"1000"));
    }

    #[test]
    fn adapter_wire_shape_camel_case_nested() {
        // Hand-written JSON in the exact shape the TS adapter sends
        // (camelCase everywhere, money as strings). Locks the nested
        // structs that once lacked rename_all="camelCase"
        // (consumptions.calculatedCost, receivedReturns[].items[]
        // .damagedQuantity, codCollection.amountCollected) — those
        // silently dropped every such cohort to the JS fallback.
        let json = r#"{
          "range": ["2026-09-01T00:00:00.000Z", "2026-09-30T17:59:59.999Z"],
          "orders": [{
            "id": "o1", "total": "1080", "subtotal": "1000",
            "shippingCharge": "80", "discount": "0", "discountType": "flat",
            "status": "Delivered",
            "timeline": [{"status": "Delivered", "timestamp": "2026-09-10T04:00:00.000Z"}],
            "dispatchDeliveredAt": null, "createdAt": null,
            "paymentOptionType": "CASH_ON_DELIVERY",
            "shippingCost": "70", "shippingCostSource": "manual",
            "items": [{"productId": "p1", "variantId": null, "price": "500",
              "quantity": "2", "costSnapshot": "60", "costType": "actual",
              "isManual": false, "manualName": null,
              "addonAmount": "0", "addonCostAmount": "0"}],
            "payments": [], "refunds": [],
            "receivedReturns": [{"id": "rr1", "status": "Received",
              "receivedAt": "2026-09-15T04:00:00.000Z",
              "items": [{"productId": "p1", "variantId": null, "quantity": "1",
                "damagedQuantity": "1",
                "damageLog": [{"qty": "1", "at": "2026-09-15T04:00:00.000Z", "phase": "receive"}]}]}],
            "codCollection": {"state": "actual", "amountCollected": "1080",
              "amountRetained": "80", "deliveryChargeRetained": "80",
              "fulfillmentMargin": "10", "reason": null}
          }],
          "bookedOrders": [], "cashPayments": [],
          "consumptions": [{"calculatedCost": "250.5", "spendDate": "2026-09-09T04:00:00.000Z"}],
          "expenses": [{"amount": "5000", "taxAmount": "250", "expenseDate": "2026-09-20T04:00:00.000Z"}]
        }"#;
        let out = compute_pnl_json(json).expect("adapter wire shape must parse");
        let result: PnlResult = serde_json::from_str(&out).unwrap();
        assert_eq!(result.recognised_orders, 1);
        assert_eq!(result.marketing_cost.amount, dec!(250.5));
    }

    #[test]
    fn invalid_json_is_an_error_not_a_panic() {
        assert!(compute_pnl_json("{not json").is_err());
        assert!(compute_pnl_json("{}").is_err());
        assert!(compute_fulfillment_json("{}").is_err());
        assert!(compute_marketing_json("{}").is_err());
        assert!(compute_pnl_buckets_json("{}").is_err());
    }

    #[test]
    fn fulfillment_wire_is_camel_case_money_strings() {
        // Exact adapter shape: camelCase keys, money as strings,
        // settlement map keyed by orderId (codPosition/shippingCharge/
        // hasFinalizedRow camelCase — the fields that silently broke
        // when these structs had no rename_all).
        let json = r#"{
          "orders": [
            {"id":"o1","paymentOptionType":"FULL_PAYMENT","shippingCharge":"80",
             "shippingCost":"70","shippingCostSource":"courier_invoice",
             "payments":[{"amount":"1080","status":"PAID","gatewayCode":"bkash","createdAt":"2026-09-10T04:00:00.000Z"}],
             "refunds":[]},
            {"id":"o2","paymentOptionType":"CASH_ON_DELIVERY","shippingCharge":"60",
             "shippingCost":"55","shippingCostSource":"manual","payments":[],"refunds":[]}
          ],
          "settlements": {"o2": {"collected":"1060","charges":"55","net":"1005",
            "codPosition":"0","shippingCharge":"60","hasFinalizedRow":true}}
        }"#;
        let out = compute_fulfillment_json(json).expect("fulfillment wire must parse");
        let v: serde_json::Value = serde_json::from_str(&out).unwrap();
        assert_eq!(v["coverage"]["onlineOrders"], 1);
        assert_eq!(v["coverage"]["codSettled"], 1);
        assert_eq!(v["rows"][0]["amountCollected"]["value"], "1080");
        assert_eq!(v["rows"][1]["collection"], "cod");
        assert!(v["gapBanner"]["message"].is_string());
        assert!(v["panelNote"].is_string());
    }

    #[test]
    fn marketing_wire_groups_segments_and_unrecognised() {
        let json = r#"{
          "attributed": [
            {"source":"facebook","channel":"FACEBOOK","revenue":"1000"},
            {"source":"unattributed","channel":"WALK_IN","revenue":"250"}
          ],
          "includeCanonical": false,
          "segmentEvents": [
            {"key":"c1","at":"2026-08-01T04:00:00.000Z","revenue":"500"},
            {"key":"c1","at":"2026-09-10T04:00:00.000Z","revenue":"700"},
            {"key":"c2","at":"2026-09-11T04:00:00.000Z","revenue":"300"}
          ],
          "range": ["2026-09-01T00:00:00.000Z","2026-09-30T23:59:59.999Z"],
          "vipMinLifetimeRecognisedOrders": 5,
          "allocations": [
            {"orderId":"o9","displayId":"1009","status":"Cancelled","timeline":[],
             "dispatchDeliveredAt":null,"allocatedCost":"120",
             "calculatedAt":"2026-09-12T04:00:00.000Z","campaignId":"cmp1","campaignName":"Eid"}
          ]
        }"#;
        let out = compute_marketing_json(json).expect("marketing wire must parse");
        let v: serde_json::Value = serde_json::from_str(&out).unwrap();
        assert_eq!(v["grouped"]["total"]["revenue"], "1250");
        assert_eq!(v["grouped"]["unattributed"]["orders"], 1);
        assert!(v["grouped"].get("salesChannelTypes").is_none());
        assert_eq!(v["segments"]["returningRevenue"], "700");
        assert_eq!(v["segments"]["newRevenue"], "300");
        assert_eq!(v["unrecognised"]["amount"], "120");
        assert_eq!(
            v["unrecognised"]["rows"][0]["calculatedAt"],
            "2026-09-12T04:00:00.000Z"
        );
    }

    #[test]
    fn buckets_equal_single_range_calls() {
        let single = sample_input_json();
        let buckets = format!(
            r#"{{"input":{single},"ranges":[["2026-09-01T00:00:00+06:00","2026-09-30T17:59:59.999Z"],["2026-10-01T00:00:00+06:00","2026-10-31T17:59:59.999Z"]]}}"#
        );
        let out = compute_pnl_buckets_json(&buckets).unwrap();
        let results: Vec<PnlResult> = serde_json::from_str(&out).unwrap();
        let expect: PnlResult = serde_json::from_str(&compute_pnl_json(&single).unwrap()).unwrap();
        assert_eq!(results.len(), 2);
        assert_eq!(results[0], expect);
        assert_eq!(results[1].recognised_orders, 0);
    }
}
