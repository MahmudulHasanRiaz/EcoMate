//! Reconciliation W1–W12 warnings. Node: WARNING_DEFS.
use rust_decimal::Decimal;
use serde_json::{Value, json};

pub(crate) fn eq(a: Decimal, b: Decimal) -> bool {
    (a - b).abs() < Decimal::new(5, 3)
}
pub(crate) fn check(
    id: &str,
    status: &str,
    expected: Value,
    actual: Value,
    explanation: String,
) -> Value {
    json!({
        "id": id, "status": status, "expected": expected,
        "actual": actual, "explanation": explanation,
    })
}
pub(crate) fn dec_of(v: &Value) -> Decimal {
    v.to_string().parse().unwrap_or_default()
}

pub(crate) struct WarningsInput<'a> {
    pub coverage: &'a Value,
    pub undated_deliveries: i64,
    pub partial_flagged: i64,
    pub return_pending: i64,
    pub unmapped: i64,
    pub overlap: &'a [String],
    pub pnl_marketing: Decimal,
    pub phone_less: i64,
    pub fulfillment: &'a Value,
    pub comp_months: i64,
    pub comp_amount: Decimal,
}

#[allow(clippy::too_many_lines)]
pub(crate) fn warnings(input: &WarningsInput) -> Vec<(&'static str, i64, String)> {
    let coverage = input.coverage;
    let partial_flagged = input.partial_flagged;
    let return_pending = input.return_pending;
    let unmapped = input.unmapped;
    let overlap = input.overlap;
    let pnl_marketing = input.pnl_marketing;
    let phone_less = input.phone_less;
    let fulfillment = input.fulfillment;
    let comp_months = input.comp_months;
    let comp_amount = input.comp_amount;
    vec![
        (
            "W1",
            coverage["cogs"]["unavailableUnits"].as_i64().unwrap_or(0),
            format!(
                "{} unit(s) without costSnapshot",
                coverage["cogs"]["unavailableUnits"].as_i64().unwrap_or(0)
            ),
        ),
        (
            "W2",
            coverage["shipping"]["unavailableOrders"]
                .as_i64()
                .unwrap_or(0),
            format!(
                "{} recognised order(s) missing shippingCost",
                coverage["shipping"]["unavailableOrders"]
                    .as_i64()
                    .unwrap_or(0)
            ),
        ),
        (
            "W3",
            coverage["fees"]["withoutFee"].as_i64().unwrap_or(0),
            format!(
                "{} PAID payment(s) missing feeAmount",
                coverage["fees"]["withoutFee"].as_i64().unwrap_or(0)
            ),
        ),
        (
            "W4",
            input.undated_deliveries,
            format!(
                "{} deliverie(s) dated via Dispatch fallback or undated",
                input.undated_deliveries
            ),
        ),
        (
            "W5",
            partial_flagged,
            format!(
                "{partial_flagged} Partial order(s) still unrecognised (no dated Partial transition) — kept value not invented"
            ),
        ),
        (
            "W6",
            return_pending,
            format!("{return_pending} Return Pending order(s) in flight"),
        ),
        (
            "W7",
            unmapped,
            format!("{unmapped} order(s) with no city/state/zip snapshot"),
        ),
        (
            "W8",
            if !overlap.is_empty() && pnl_marketing > Decimal::ZERO {
                overlap.len() as i64
            } else {
                0
            },
            if !overlap.is_empty() && pnl_marketing > Decimal::ZERO {
                format!("possible ad-spend double entry: {}", overlap.join(", "))
            } else {
                "no ad-keyword category overlap".to_string()
            },
        ),
        (
            "W9",
            phone_less,
            format!("{phone_less} phone-less guest order(s) unattributable"),
        ),
        (
            "W10",
            coverage["marketing"]["undatedRows"].as_i64().unwrap_or(0),
            if coverage["marketing"]["undatedRows"].as_i64().unwrap_or(0) > 0 {
                format!(
                    "{} consumption(s) missing spendDate (৳{})",
                    coverage["marketing"]["undatedRows"].as_i64().unwrap_or(0),
                    coverage["marketing"]["undatedAmount"]
                )
            } else {
                "all consumption rows dated".to_string()
            },
        ),
        (
            "W11",
            fulfillment["coverage"]["codUnsettled"]
                .as_i64()
                .unwrap_or(0),
            if fulfillment["coverage"]["codUnsettled"]
                .as_i64()
                .unwrap_or(0)
                > 0
            {
                format!(
                    "{} COD order(s) with unavailable settlement (৳{} courier cost)",
                    fulfillment["coverage"]["codUnsettled"]
                        .as_i64()
                        .unwrap_or(0),
                    fulfillment["coverage"]["unknownAmount"]
                )
            } else {
                "no unsettled COD orders".to_string()
            },
        ),
        (
            "W12",
            comp_months,
            if comp_months > 0 {
                format!(
                    "manual salary/commission expense in {comp_months} month(s) that also have auto-posted compensation (৳{comp_amount}) — possible double entry"
                )
            } else {
                "no manual/auto compensation overlap".to_string()
            },
        ),
    ]
}
