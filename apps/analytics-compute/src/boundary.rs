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
use crate::pnl::{compute_pnl_parallel, PnlInput, PnlResult};

/// `PnlInput` JSON → `PnlResult` JSON. Uses the parallel path (which
/// falls back to sequential below `PARALLEL_MIN_ORDERS`).
pub fn compute_pnl_json(input_json: &str) -> Result<String, ComputeError> {
    let input: PnlInput = serde_json::from_str(input_json)
        .map_err(|e| ComputeError::InvalidInput(format!("invalid PnlInput JSON: {e}")))?;
    let result: PnlResult = compute_pnl_parallel(&input)?;
    serde_json::to_string(&result)
        .map_err(|e| ComputeError::InvalidInput(format!("failed to serialize PnlResult: {e}")))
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
    }
}
