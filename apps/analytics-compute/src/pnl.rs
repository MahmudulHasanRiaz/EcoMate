//! P&L — pure port of `computePnl` (+ `summariseExpenses`,
//! `cogsGapReason`, `ladderGapReason`) from
//! `apps/backend/src/business-analytics/analytics-pnl.service.ts`.
//!
//! Delivered-only recognition per metric-contract (never duplicated here).
//! Gross Sales = Σ price×qty ONLY — `Order.shippingCharge` is never
//! inside; `Order.total` is read ONLY for the L1 Booked lens (intake),
//! never for the ladder; `Order.paymentStatus` is never a settlement
//! input (D11).
//!
//! Date bases: revenue → Delivered transition (Dispatch.deliveredAt
//! fallback); returns → return transition; refunds → processedAt ??
//! createdAt; marketing → spendDate ONLY; expenses → expenseDate; gateway
//! fees → the recognised order cohort (cost follows its revenue).
//!
//! ## Parallelism (Rayon, per current best practice)
//! The cohort loop is a textbook fold/reduce: each order is independent
//! (its recognition, allocation, return impact and DCR depend only on
//! that order), and the accumulator merge is field-wise `Decimal`/counter
//! addition — associative, with `PnlAccum::default()` as the identity —
//! so the parallel reduction is *exact*, not merely close: `Decimal`
//! addition of 2dp money values is exact (no rounding, unlike `f64`
//! summation, whose grouping changes the result). That is why the
//! parallel path can promise bit-identical output to the sequential path,
//! and the test suite asserts `compute_pnl_parallel == compute_pnl` on a
//! mixed cohort. No shared mutable state, no `Mutex` — per-thread
//! accumulators merged by `reduce`, the Rayon-recommended shape.
//! Small cohorts (< `PARALLEL_MIN_ORDERS`) run sequentially: Rayon
//! scheduling overhead exceeds the win when there is little work, and
//! `with_min_len(64)` keeps the split granularity coarse.

use crate::error::ComputeError;
use crate::metric::{
    allocate_discount, classify_refund, cogs_line_state, compute_contribution_profit,
    compute_fulfillment_margin, compute_margin, compute_net_profit, compute_operating_profit,
    compute_total_business_contribution, fulfillment_cost_state, infer_delivery_charge_retained,
    marketing_period_cost, resolve_partial_recognition, resolve_return, resolve_revenue_event,
    CogsCostType, CostState, FulfillmentCostSource, MarketingConsumptionRow, RefundTreatment,
    RevenueEventInput, ShippingRefundInference, TimelineEntry,
};
use crate::money::round2;
use crate::return_impact::{
    compute_received_return_impact, received_return_quantities, ReceivedReturnEvent,
    ReturnMatchItem,
};
use crate::settlement::{collection_kind_of, CodCollection, CodCollectionState, CollectionKind};
use chrono::{DateTime, Utc};
use rayon::prelude::*;
use rust_decimal::Decimal;
use serde::{Deserialize, Serialize};

/// Below this cohort size the sequential path is used (Rayon scheduling
/// overhead exceeds the win on small cohorts).
pub const PARALLEL_MIN_ORDERS: usize = 512;
/// Smallest piece Rayon will split the cohort into (`with_min_len`).
pub const PARALLEL_MIN_LEN: usize = 64;

// ---------------------------------------------------------------------------
// Pure inputs (Prisma rows mapped to plain numbers before entry)
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum DiscountType {
    Flat,
    Percentage,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PnlCostType {
    Actual,
    Estimated,
    /// 'not_set' = manual line with cost left blank: costSnapshot holds
    /// the full price, so COGS counts it exactly like any other snapshot
    /// — the line's profit contribution is 0 — and the line is
    /// additionally surfaced in `costNotSet`.
    NotSet,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PnlItemInput {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub product_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub variant_id: Option<String>,
    pub price: Decimal,
    pub quantity: Decimal,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cost_snapshot: Option<Decimal>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cost_type: Option<PnlCostType>,
    #[serde(default)]
    pub is_manual: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub manual_name: Option<String>,
    /// Customization add-on line totals — revenue + cost.
    #[serde(default)]
    pub addon_amount: Decimal,
    #[serde(default)]
    pub addon_cost_amount: Decimal,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PnlPaymentInput {
    pub amount: Decimal,
    pub status: String,
    pub gateway_code: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub fee_amount: Option<Decimal>,
    pub created_at: DateTime<Utc>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PnlRefundInput {
    pub amount: Decimal,
    pub status: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub processed_at: Option<DateTime<Utc>>,
    pub created_at: DateTime<Utc>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PnlOrderInput {
    pub id: String,
    pub total: Decimal,
    pub subtotal: Decimal,
    pub shipping_charge: Decimal,
    pub discount: Decimal,
    pub discount_type: DiscountType,
    pub status: String,
    #[serde(default)]
    pub timeline: Vec<TimelineEntry>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub dispatch_delivered_at: Option<DateTime<Utc>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub created_at: Option<DateTime<Utc>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub payment_option_type: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub shipping_cost: Option<Decimal>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub shipping_cost_source: Option<FulfillmentCostSource>,
    #[serde(default)]
    pub items: Vec<PnlItemInput>,
    #[serde(default)]
    pub payments: Vec<PnlPaymentInput>,
    #[serde(default)]
    pub refunds: Vec<PnlRefundInput>,
    /// RECEIVED-or-later Return rows (item-level partial returns, §1).
    #[serde(default)]
    pub received_returns: Vec<ReceivedReturnEvent>,
    /// Authoritative COD collection (settlement source) for DCR (§5).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cod_collection: Option<CodCollection>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PnlBookedOrder {
    pub created_at: DateTime<Utc>,
    pub total: Decimal,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PnlExpenseInput {
    pub amount: Decimal,
    pub tax_amount: Decimal,
    pub expense_date: DateTime<Utc>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PnlInput {
    pub range: (DateTime<Utc>, DateTime<Utc>),
    /// Recognised-candidate set: non-trashed orders matching column filters.
    pub orders: Vec<PnlOrderInput>,
    pub booked_orders: Vec<PnlBookedOrder>,
    /// PAID payments by createdAt (L3).
    pub cash_payments: Vec<PnlPaymentInput>,
    /// spendDate-only contract: allocatedAt is never a financial date.
    pub consumptions: Vec<MarketingConsumptionRow>,
    pub expenses: Vec<PnlExpenseInput>,
}

// ---------------------------------------------------------------------------
// Result shape (mirrors the TS `PnlResult` field-for-field, camelCase JSON)
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MoneyAmount {
    pub amount: Decimal,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReturnsLine {
    pub amount: Decimal,
    pub received_amount: Decimal,
    pub partial_amount: Decimal,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PartialRecognitionLine {
    pub orders: u64,
    pub gross_sales: Decimal,
    pub net_sales: Decimal,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CogsLine {
    pub amount: Decimal,
    pub state: CostState,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CostNotSetLine {
    pub units: Decimal,
    pub amount: Decimal,
    pub lines: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Margins {
    pub gross: Option<Decimal>,
    pub contribution: Option<Decimal>,
    pub operating: Option<Decimal>,
    pub net: Option<Decimal>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CogsCoverage {
    pub actual_pct: Decimal,
    pub estimated_pct: Decimal,
    pub unavailable_units: Decimal,
    pub unavailable_items: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ShippingCoverage {
    pub actual_orders: u64,
    pub estimated_orders: u64,
    pub unavailable_orders: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FeesCoverage {
    pub paid_payments: u64,
    pub with_fee: u64,
    pub without_fee: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MarketingCoverage {
    pub dated_rows: u64,
    pub undated_rows: u64,
    pub dated_amount: Decimal,
    pub undated_amount: Decimal,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DeliveryCoverage {
    pub online_orders: u64,
    pub cod_orders: u64,
    pub collection_unavailable_orders: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PnlCoverage {
    pub cogs: CogsCoverage,
    pub shipping: ShippingCoverage,
    pub fees: FeesCoverage,
    pub marketing: MarketingCoverage,
    pub delivery: DeliveryCoverage,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PnlBridge {
    pub contribution_profit: Decimal,
    pub delivery_charge_retained: Decimal,
    pub delivery_charge_retained_state: CostState,
    pub fulfillment_margin: Decimal,
    pub total_business_contribution: Decimal,
    pub operating_profit: Decimal,
    pub net_profit: Decimal,
    /// Structural R15 guard: FM is never an operand.
    pub operands: Vec<String>,
    pub cod_recognised_orders: u64,
    pub cod_settled_orders: u64,
    pub cod_unsettled_orders: u64,
    pub excluded_cod_shipping_charge: Decimal,
    pub shipping_refund_inferences: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PnlLenses {
    pub booked: Decimal,
    pub recognised: Decimal,
    pub cash_collected: Decimal,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DateSourceMix {
    pub timeline: u64,
    pub dispatch: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PnlStrip {
    pub booked_orders: u64,
    pub booked_amount: Decimal,
    pub recognised: u64,
    pub in_fulfilment: u64,
    pub delivered: u64,
    pub not_yet_recognised: u64,
    pub recognition_rate: Option<Decimal>,
    pub date_source_mix: DateSourceMix,
    pub undated_deliveries: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PnlResult {
    pub recognised_orders: u64,
    pub gross_sales: MoneyAmount,
    pub discounts: MoneyAmount,
    pub returns: ReturnsLine,
    pub refunds_reversal: MoneyAmount,
    pub informational_refunds: Decimal,
    pub return_events: u64,
    /// Dated received-return events included in the Returns line.
    pub return_received_events: u64,
    pub return_received_undated_events: u64,
    pub partial_recognition: PartialRecognitionLine,
    pub net_sales: MoneyAmount,
    pub cogs: CogsLine,
    pub cost_not_set: CostNotSetLine,
    pub returned_cogs: MoneyAmount,
    /// Damage loss re-expensed at its own event date (never a restock).
    pub damaged_cogs: MoneyAmount,
    pub gross_profit: MoneyAmount,
    pub fulfillment_cost: CogsLine,
    pub payment_fees: CogsLine,
    pub marketing_cost: CogsLine,
    pub contribution_profit: MoneyAmount,
    pub operating_expenses: MoneyAmount,
    pub operating_profit: MoneyAmount,
    pub other_costs: OtherCostsLine,
    pub net_profit: MoneyAmount,
    pub margins: Margins,
    pub coverage: PnlCoverage,
    pub bridge: PnlBridge,
    pub lenses: PnlLenses,
    pub strip: PnlStrip,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OtherCostsLine {
    pub value: Option<Decimal>,
    pub state: CostState,
}

// ---------------------------------------------------------------------------
// Accumulator: one order folds into it; two accumulators merge exactly.
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Default)]
struct PnlAccum {
    recognised_orders: u64,
    gross: Decimal,
    discounts: Decimal,
    returns: Decimal,
    refunds_reversal: Decimal,
    informational_refunds: Decimal,
    return_events: u64,
    returns_received_value: Decimal,
    returns_partial_value: Decimal,
    received_return_events: u64,
    received_return_undated_events: u64,
    partial_orders: u64,
    partial_gross: Decimal,
    partial_net: Decimal,
    cogs: Decimal,
    returned_cogs: Decimal,
    damaged_cogs_expense: Decimal,
    cogs_actual_units: Decimal,
    cogs_estimated_units: Decimal,
    cogs_unavailable_units: Decimal,
    cogs_unavailable_items: u64,
    cost_not_set_units: Decimal,
    cost_not_set_amount: Decimal,
    cost_not_set_lines: u64,
    fulfillment: Decimal,
    ship_actual: u64,
    ship_estimated: u64,
    ship_unavailable: u64,
    fees: Decimal,
    fees_missing: bool,
    paid_payments: u64,
    with_fee: u64,
    without_fee: u64,
    dcr: Decimal,
    cod_recognised: u64,
    cod_settled: u64,
    cod_unsettled: u64,
    excluded_cod_shipping: Decimal,
    inferences: u64,
    online_recognised: u64,
    date_timeline: u64,
    date_dispatch: u64,
    undated: u64,
    delivered_in_range: u64,
    in_fulfilment: u64,
    not_yet_recognised: u64,
}

fn in_range(at: Option<DateTime<Utc>>, range: (DateTime<Utc>, DateTime<Utc>)) -> bool {
    matches!(at, Some(d) if d >= range.0 && d <= range.1)
}

fn cogs_cost_type(t: Option<PnlCostType>) -> Option<CogsCostType> {
    match t {
        Some(PnlCostType::Actual) => Some(CogsCostType::Actual),
        Some(PnlCostType::Estimated) => Some(CogsCostType::Estimated),
        Some(PnlCostType::NotSet) | None => None,
    }
}

impl PnlAccum {
    fn merge(&mut self, other: PnlAccum) {
        macro_rules! add {
            ($f:ident) => {
                self.$f += other.$f;
            };
        }
        add!(recognised_orders);
        add!(gross);
        add!(discounts);
        add!(returns);
        add!(refunds_reversal);
        add!(informational_refunds);
        add!(return_events);
        add!(returns_received_value);
        add!(returns_partial_value);
        add!(received_return_events);
        add!(received_return_undated_events);
        add!(partial_orders);
        add!(partial_gross);
        add!(partial_net);
        add!(cogs);
        add!(returned_cogs);
        add!(damaged_cogs_expense);
        add!(cogs_actual_units);
        add!(cogs_estimated_units);
        add!(cogs_unavailable_units);
        add!(cogs_unavailable_items);
        add!(cost_not_set_units);
        add!(cost_not_set_amount);
        add!(cost_not_set_lines);
        add!(fulfillment);
        add!(ship_actual);
        add!(ship_estimated);
        add!(ship_unavailable);
        add!(fees);
        add!(paid_payments);
        add!(with_fee);
        add!(without_fee);
        add!(dcr);
        add!(cod_recognised);
        add!(cod_settled);
        add!(cod_unsettled);
        add!(excluded_cod_shipping);
        add!(inferences);
        add!(online_recognised);
        add!(date_timeline);
        add!(date_dispatch);
        add!(undated);
        add!(delivered_in_range);
        add!(in_fulfilment);
        add!(not_yet_recognised);
        self.fees_missing = self.fees_missing || other.fees_missing;
    }

    fn accumulate(&mut self, order: &PnlOrderInput, range: (DateTime<Utc>, DateTime<Utc>)) {
        let rev = resolve_revenue_event(&RevenueEventInput {
            timeline: &order.timeline,
            dispatch_delivered_at: order.dispatch_delivered_at,
            current_status: Some(&order.status),
        });
        if rev.undated_delivery {
            self.undated += 1;
        }

        let ret = resolve_return(&order.timeline, rev.revenue_date);

        // Partial-delivery recognition (§3): kept items earn revenue on the
        // latest dated Partial transition. Status alone never invents a date.
        let partial = resolve_partial_recognition(&order.status, &order.timeline);
        let revenue_date = if rev.recognised {
            rev.revenue_date
        } else {
            partial.partial_at
        };

        // Event-dated lines (returns + refund reversals) belong to the period
        // of the EVENT, not the revenue period: a delivery-recognised order
        // returned or refunded in range reverses here even when delivered
        // earlier (P1 is never rewritten).
        let recognised_ever = rev.recognised || partial.recognised;
        let in_cohort = recognised_ever && in_range(revenue_date, range);

        let line_grosses: Vec<Decimal> = order
            .items
            .iter()
            .map(|i| i.price * i.quantity + i.addon_amount)
            .collect();
        let gross_sum: Decimal = line_grosses.iter().sum();
        let effective_discount = match order.discount_type {
            DiscountType::Percentage => order.subtotal * order.discount / Decimal::new(100, 0),
            DiscountType::Flat => order.discount,
        };
        let allocated = allocate_discount(&line_grosses, effective_discount);
        let line_nets: Vec<Decimal> = allocated.iter().map(|a| a.net).collect();

        if rev.recognised {
            if ret.reverses_revenue && in_range(ret.return_at, range) {
                self.return_events += 1;
                self.returns += line_nets.iter().sum::<Decimal>();
                for item in &order.items {
                    if let Some(snap) = item.cost_snapshot {
                        self.returned_cogs += snap * item.quantity;
                    }
                    // The frozen add-on cost reverses with the line (Q15).
                    self.returned_cogs += item.addon_cost_amount;
                }
            }
            // A dated return already takes the reversal (in whichever period
            // it landed); a later refund is informational only. An undated
            // return takes nothing, so a dated refund is the reversal (D7,
            // R12). NOTE: `was_returned` is date-based, not range-based —
            // a reversal dated outside the range still makes the refund
            // informational, exactly as in TS.
            let was_returned = ret.reverses_revenue && ret.return_at.is_some();
            for refund in &order.refunds {
                if refund.status != "completed" {
                    continue;
                }
                let treatment = classify_refund(true, was_returned);
                let at = refund.processed_at.unwrap_or(refund.created_at);
                match treatment {
                    RefundTreatment::Reversal => {
                        if in_range(Some(at), range) {
                            self.refunds_reversal += refund.amount;
                        }
                    }
                    RefundTreatment::Informational => {
                        if in_range(Some(at), range) {
                            self.informational_refunds += refund.amount;
                        }
                    }
                    RefundTreatment::NotAReversal => {}
                }
            }
        } else {
            // Never delivered: not a reversal (nothing was recognised), but
            // the completed refund still counts in Total Refunds
            // (informational). NOTE: partial-recognised orders take this
            // branch too — `rev.recognised` is false for them — so their
            // refunds are informational only, never reversals. Same as TS.
            for refund in &order.refunds {
                if refund.status != "completed" {
                    continue;
                }
                let at = refund.processed_at.unwrap_or(refund.created_at);
                if in_range(Some(at), range) {
                    self.informational_refunds += refund.amount;
                }
            }
        }

        // §1 item-level partial returns — delivered orders only. A
        // whole-order reversal already took the full net + COGS (R12):
        // never add item-level deductions on top. Partial orders exclude
        // returned units from their kept recognition instead (below), so
        // they never deduct twice either.
        let order_return_items: Vec<ReturnMatchItem> = order
            .items
            .iter()
            .map(|i| ReturnMatchItem {
                product_id: i.product_id.clone(),
                variant_id: i.variant_id.clone(),
                price: i.price,
                quantity: i.quantity,
                cost_snapshot: i.cost_snapshot,
                addon_amount: Some(i.addon_amount),
                addon_cost_amount: Some(i.addon_cost_amount),
            })
            .collect();
        let return_impact = if recognised_ever && !order.received_returns.is_empty() {
            Some(compute_received_return_impact(
                &order.received_returns,
                &order_return_items,
                Some(range),
            ))
        } else {
            None
        };
        if let Some(impact) = &return_impact {
            if rev.recognised && !partial.recognised && !ret.reverses_revenue {
                self.returns += impact.value;
                self.returns_received_value += impact.value;
                self.returned_cogs += impact.cogs_reversal;
                self.received_return_events += impact.events;
                self.received_return_undated_events += impact.undated_events;
            }
            // Damaged units never restocked: their cost stays a loss. For a
            // partial order, kept-item recognition already excluded every
            // returned unit, so the receive-damaged portion must be expensed
            // explicitly. A whole-order reversal reverses the full line; the
            // damaged portion is added back at its own event date so prior
            // periods are never rewritten.
            if partial.recognised || (ret.reverses_revenue && in_range(ret.return_at, range)) {
                self.damaged_cogs_expense += impact.receive_damage_cost;
            }
            // Later damage is always event-dated by the damage log itself.
            self.damaged_cogs_expense += impact.later_damage_expense;
        }

        if !in_cohort {
            // Pipeline accounting for the recognition strip (snapshot over
            // the candidate set; cancelled orders are simply not in
            // fulfilment).
            if !recognised_ever && !rev.undated_delivery && order.status != "Cancelled" {
                self.in_fulfilment += 1;
            }
            if let Some(created_at) = order.created_at {
                if created_at >= range.0 && created_at <= range.1 && !recognised_ever {
                    self.not_yet_recognised += 1;
                }
            }
            return;
        }

        self.recognised_orders += 1;
        if partial.recognised {
            self.date_timeline += 1;
        } else {
            match rev.revenue_date_source {
                Some(crate::metric::RevenueDateSource::Timeline) => self.date_timeline += 1,
                Some(crate::metric::RevenueDateSource::Dispatch) => self.date_dispatch += 1,
                None => {}
            }
        }
        let delivered_transition = order
            .timeline
            .iter()
            .any(|e| e.status == "Delivered" && in_range(e.timestamp, range));
        if delivered_transition {
            self.delivered_in_range += 1;
        }

        if partial.recognised {
            // Kept-items recognition: order items minus received-returned
            // units. Courier-reported undelivered quantities are not
            // carried by Dispatch (status text only), so the derivable kept
            // portion is used.
            let returned_qty =
                received_return_quantities(&order.received_returns, &order_return_items);
            let mut kept_gross = Decimal::ZERO;
            let mut kept_net = Decimal::ZERO;
            for (i, item) in order.items.iter().enumerate() {
                let kept = (item.quantity - returned_qty.get(i).copied().unwrap_or(Decimal::ZERO))
                    .max(Decimal::ZERO);
                if kept == Decimal::ZERO {
                    continue;
                }
                // kept > 0 ⇒ quantity > 0, so the division is safe (no
                // `checked_div` fallback needed; TS divides the same way).
                // `kept_share` is a repeating decimal for shares like 1/3
                // or 2/3, so every MONEY product of it is rounded to the
                // paisa here (half away from zero, like `round2`): a money
                // figure must be a whole number of paisa, and the TS float
                // happened to land on the whole paisa by rounding — e.g.
                // 1500 × (1/3) is exactly 500 in both. Without this,
                // `Decimal` would carry 499.999…95 into net sales.
                let kept_share = kept / item.quantity;
                kept_gross += round2(item.price * kept + item.addon_amount * kept_share);
                kept_net += round2(line_nets[i] * kept_share);
                self.returns_partial_value += round2(
                    item.price * (item.quantity - kept)
                        + item.addon_amount * (Decimal::ONE - kept_share),
                );
                // Add-on cost is a frozen recorded figure: it joins COGS for
                // the kept share whether or not the base cost snapshot
                // exists (Q15).
                self.cogs += round2(item.addon_cost_amount * kept_share);

                if item.cost_type == Some(PnlCostType::NotSet) {
                    if let Some(snap) = item.cost_snapshot {
                        // Manual line, cost blank (Workstream C): the snapshot
                        // IS the full price — COGS counts it, profit
                        // contribution is 0, and the line is flagged in the
                        // costNotSet bucket (never 'unavailable': a cost figure
                        // exists, it is just known to be a placeholder).
                        self.cogs += snap * kept;
                        self.cost_not_set_units += kept;
                        self.cost_not_set_amount += snap * kept;
                        self.cost_not_set_lines += 1;
                        continue;
                    }
                }
                let state = cogs_line_state(item.cost_snapshot, cogs_cost_type(item.cost_type));
                if let Some(snap) = item.cost_snapshot {
                    self.cogs += snap * kept;
                    if state == CostState::Actual {
                        self.cogs_actual_units += kept;
                    } else {
                        self.cogs_estimated_units += kept;
                    }
                } else {
                    self.cogs_unavailable_units += kept;
                    self.cogs_unavailable_items += 1;
                }
            }
            self.gross += kept_gross;
            self.discounts += kept_gross - kept_net;
            self.partial_orders += 1;
            self.partial_gross += kept_gross;
            self.partial_net += kept_net;
        } else {
            self.gross += gross_sum;
            self.discounts += allocated.iter().map(|a| a.allocated).sum::<Decimal>();

            for item in &order.items {
                // Add-on cost is frozen on the line (Q15): always part of COGS.
                self.cogs += item.addon_cost_amount;
                if item.cost_type == Some(PnlCostType::NotSet) {
                    if let Some(snap) = item.cost_snapshot {
                        self.cogs += snap * item.quantity;
                        self.cost_not_set_units += item.quantity;
                        self.cost_not_set_amount += snap * item.quantity;
                        self.cost_not_set_lines += 1;
                        continue;
                    }
                }
                let state = cogs_line_state(item.cost_snapshot, cogs_cost_type(item.cost_type));
                if let Some(snap) = item.cost_snapshot {
                    self.cogs += snap * item.quantity;
                    if state == CostState::Actual {
                        self.cogs_actual_units += item.quantity;
                    } else {
                        self.cogs_estimated_units += item.quantity;
                    }
                } else {
                    // Unavailable units are counted, never summed as zero;
                    // the current standardCost is never consulted (no
                    // back-fill, §2.3).
                    self.cogs_unavailable_units += item.quantity;
                    self.cogs_unavailable_items += 1;
                }
            }
        }

        let ship_state = fulfillment_cost_state(order.shipping_cost, order.shipping_cost_source);
        self.fulfillment += order.shipping_cost.unwrap_or(Decimal::ZERO);
        match ship_state {
            CostState::Actual => self.ship_actual += 1,
            CostState::Estimated => self.ship_estimated += 1,
            _ => self.ship_unavailable += 1,
        }

        for payment in &order.payments {
            if payment.status != "PAID" {
                continue;
            }
            self.paid_payments += 1;
            if let Some(fee) = payment.fee_amount {
                self.fees += fee;
                self.with_fee += 1;
            } else {
                self.without_fee += 1;
                self.fees_missing = true;
            }
        }

        let kind = collection_kind_of(order.payment_option_type.as_deref());
        if kind == CollectionKind::Online {
            self.online_recognised += 1;
            let refund_total: Decimal = order
                .refunds
                .iter()
                .filter(|r| r.status == "completed")
                .map(|r| r.amount)
                .sum();
            let outcome = infer_delivery_charge_retained(order.shipping_charge, refund_total, true);
            self.dcr += outcome.retained.unwrap_or(Decimal::ZERO);
            if outcome.inference != ShippingRefundInference::None {
                self.inferences += 1;
            }
        } else {
            self.cod_recognised += 1;
            let retained = match &order.cod_collection {
                Some(c) if c.state == CodCollectionState::Actual => c.delivery_charge_retained,
                _ => None,
            };
            if let Some(retained) = retained {
                self.dcr += retained;
                self.cod_settled += 1;
            } else {
                // R18: COD collection is never inferred. Missing settlement
                // data keeps the state unavailable and excludes the charge
                // from the total.
                self.cod_unsettled += 1;
                self.excluded_cod_shipping += order.shipping_charge;
            }
        }
    }
}

fn finalize(acc: PnlAccum, input: &PnlInput) -> Result<PnlResult, ComputeError> {
    let range = input.range;
    let net_sales = acc.gross - acc.discounts - acc.returns - acc.refunds_reversal;
    let cogs_net = acc.cogs - acc.returned_cogs + acc.damaged_cogs_expense;
    let gross_profit = net_sales - cogs_net;

    let cogs_state = if acc.cogs_unavailable_units > Decimal::ZERO {
        CostState::Unavailable
    } else if acc.cogs_estimated_units > Decimal::ZERO {
        CostState::Estimated
    } else {
        CostState::Actual
    };
    let ship_state_agg = if acc.ship_unavailable > 0 {
        CostState::Unavailable
    } else if acc.ship_estimated > 0 {
        CostState::Estimated
    } else {
        CostState::Actual
    };

    let marketing = marketing_period_cost(&input.consumptions, range.0, range.1)?;

    let mut opex = Decimal::ZERO;
    for expense in &input.expenses {
        if expense.expense_date >= range.0 && expense.expense_date <= range.1 {
            opex += expense.amount + expense.tax_amount;
        }
    }

    let contribution_profit = compute_contribution_profit(
        net_sales,
        cogs_net,
        acc.fulfillment,
        acc.fees,
        marketing.total,
    );
    let dcr_state = if acc.cod_unsettled > 0 {
        CostState::Unavailable
    } else {
        CostState::Actual
    };
    let fulfillment_margin = compute_fulfillment_margin(acc.dcr, acc.fulfillment);
    let tbc = compute_total_business_contribution(contribution_profit, acc.dcr);
    let operating_profit = compute_operating_profit(tbc, opex);
    let net_profit = compute_net_profit(tbc, opex);

    let booked: Decimal = input
        .booked_orders
        .iter()
        .filter(|b| b.created_at >= range.0 && b.created_at <= range.1)
        .map(|b| b.total)
        .sum();
    let cash: Decimal = input
        .cash_payments
        .iter()
        .filter(|p| p.status == "PAID" && p.created_at >= range.0 && p.created_at <= range.1)
        .map(|p| p.amount)
        .sum();

    let total_cogs_units =
        acc.cogs_actual_units + acc.cogs_estimated_units + acc.cogs_unavailable_units;

    Ok(PnlResult {
        recognised_orders: acc.recognised_orders,
        gross_sales: MoneyAmount { amount: acc.gross },
        discounts: MoneyAmount {
            amount: acc.discounts,
        },
        returns: ReturnsLine {
            amount: acc.returns,
            received_amount: acc.returns_received_value,
            partial_amount: acc.returns_partial_value,
        },
        refunds_reversal: MoneyAmount {
            amount: acc.refunds_reversal,
        },
        informational_refunds: acc.informational_refunds,
        return_events: acc.return_events,
        return_received_events: acc.received_return_events,
        return_received_undated_events: acc.received_return_undated_events,
        partial_recognition: PartialRecognitionLine {
            orders: acc.partial_orders,
            gross_sales: acc.partial_gross,
            net_sales: acc.partial_net,
        },
        net_sales: MoneyAmount { amount: net_sales },
        cogs: CogsLine {
            amount: cogs_net,
            state: cogs_state,
        },
        cost_not_set: CostNotSetLine {
            units: acc.cost_not_set_units,
            amount: acc.cost_not_set_amount,
            lines: acc.cost_not_set_lines,
        },
        returned_cogs: MoneyAmount {
            amount: acc.returned_cogs,
        },
        damaged_cogs: MoneyAmount {
            amount: acc.damaged_cogs_expense,
        },
        gross_profit: MoneyAmount {
            amount: gross_profit,
        },
        fulfillment_cost: CogsLine {
            amount: acc.fulfillment,
            state: ship_state_agg,
        },
        payment_fees: CogsLine {
            amount: acc.fees,
            state: if acc.fees_missing {
                CostState::Unavailable
            } else {
                CostState::Actual
            },
        },
        marketing_cost: CogsLine {
            amount: marketing.total,
            state: marketing.state,
        },
        contribution_profit: MoneyAmount {
            amount: contribution_profit,
        },
        operating_expenses: MoneyAmount { amount: opex },
        operating_profit: MoneyAmount {
            amount: operating_profit,
        },
        other_costs: OtherCostsLine {
            value: None,
            state: crate::metric::OTHER_COSTS_STATE,
        },
        net_profit: MoneyAmount { amount: net_profit },
        margins: Margins {
            gross: compute_margin(gross_profit, Some(net_sales)),
            contribution: compute_margin(contribution_profit, Some(net_sales)),
            operating: compute_margin(operating_profit, Some(net_sales)),
            net: compute_margin(net_profit, Some(net_sales)),
        },
        coverage: PnlCoverage {
            cogs: CogsCoverage {
                actual_pct: if total_cogs_units > Decimal::ZERO {
                    acc.cogs_actual_units / total_cogs_units * Decimal::new(100, 0)
                } else {
                    Decimal::new(100, 0)
                },
                estimated_pct: if total_cogs_units > Decimal::ZERO {
                    acc.cogs_estimated_units / total_cogs_units * Decimal::new(100, 0)
                } else {
                    Decimal::ZERO
                },
                unavailable_units: acc.cogs_unavailable_units,
                unavailable_items: acc.cogs_unavailable_items,
            },
            shipping: ShippingCoverage {
                actual_orders: acc.ship_actual,
                estimated_orders: acc.ship_estimated,
                unavailable_orders: acc.ship_unavailable,
            },
            fees: FeesCoverage {
                paid_payments: acc.paid_payments,
                with_fee: acc.with_fee,
                without_fee: acc.without_fee,
            },
            marketing: MarketingCoverage {
                dated_rows: marketing.dated_rows,
                undated_rows: marketing.undated_rows,
                dated_amount: marketing.dated_amount,
                undated_amount: marketing.undated_amount,
            },
            delivery: DeliveryCoverage {
                online_orders: acc.online_recognised,
                cod_orders: acc.cod_recognised,
                collection_unavailable_orders: acc.cod_unsettled,
            },
        },
        bridge: PnlBridge {
            contribution_profit,
            delivery_charge_retained: acc.dcr,
            delivery_charge_retained_state: dcr_state,
            fulfillment_margin,
            total_business_contribution: tbc,
            operating_profit,
            net_profit,
            operands: vec![
                "contributionProfit".to_string(),
                "deliveryChargeRetained".to_string(),
            ],
            cod_recognised_orders: acc.cod_recognised,
            cod_settled_orders: acc.cod_settled,
            cod_unsettled_orders: acc.cod_unsettled,
            excluded_cod_shipping_charge: acc.excluded_cod_shipping,
            shipping_refund_inferences: acc.inferences,
        },
        lenses: PnlLenses {
            booked,
            recognised: net_sales,
            cash_collected: cash,
        },
        strip: PnlStrip {
            booked_orders: input.booked_orders.len() as u64,
            booked_amount: booked,
            recognised: acc.recognised_orders,
            in_fulfilment: acc.in_fulfilment,
            delivered: acc.delivered_in_range,
            not_yet_recognised: acc.not_yet_recognised,
            recognition_rate: if input.booked_orders.is_empty() {
                None
            } else {
                Some(
                    Decimal::from(acc.recognised_orders)
                        / Decimal::from(input.booked_orders.len() as u64),
                )
            },
            date_source_mix: DateSourceMix {
                timeline: acc.date_timeline,
                dispatch: acc.date_dispatch,
            },
            undated_deliveries: acc.undated,
        },
    })
}

/// The P&L ladder + bridge over a recognised-candidate cohort.
/// Sequential path — the reference implementation the parallel path must
/// match exactly (see the `parallel_matches_sequential` test).
pub fn compute_pnl(input: &PnlInput) -> Result<PnlResult, ComputeError> {
    let mut acc = PnlAccum::default();
    for order in &input.orders {
        acc.accumulate(order, input.range);
    }
    finalize(acc, input)
}

/// The P&L over a cohort, sharded across Rayon's work-stealing pool
/// (`fold` per-thread accumulators + `reduce` merge). Output is identical
/// to `compute_pnl` by construction — same per-order fold, same associative
/// merge — and the test suite asserts equality on a mixed cohort.
/// Cohorts below `PARALLEL_MIN_ORDERS` run sequentially.
pub fn compute_pnl_parallel(input: &PnlInput) -> Result<PnlResult, ComputeError> {
    if input.orders.len() < PARALLEL_MIN_ORDERS {
        return compute_pnl(input);
    }
    let range = input.range;
    let acc = input
        .orders
        .par_iter()
        .with_min_len(PARALLEL_MIN_LEN)
        .fold(PnlAccum::default, |mut acc, order| {
            acc.accumulate(order, range);
            acc
        })
        .reduce(PnlAccum::default, |mut a, b| {
            a.merge(b);
            a
        });
    finalize(acc, input)
}

// ---------------------------------------------------------------------------
// Expense summary (P9-owned domain; P2 exposes the company-level rollup)
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExpenseSummaryRow {
    pub amount: Decimal,
    pub tax_amount: Decimal,
    pub expense_date: DateTime<Utc>,
    pub category: ExpenseCategory,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExpenseCategory {
    pub id: String,
    pub name: String,
    pub expense_kind: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExpenseCategoryTotal {
    pub category_id: String,
    pub name: String,
    pub expense_kind: String,
    pub total: Decimal,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExpenseKindTotals {
    pub fixed: Decimal,
    pub variable: Decimal,
    pub unclassified: Decimal,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExpenseSummary {
    pub total: Decimal,
    /// First-seen category order (JS `Map` insertion order, preserved).
    pub by_category: Vec<ExpenseCategoryTotal>,
    pub by_kind: ExpenseKindTotals,
}

pub fn summarise_expenses(
    rows: &[ExpenseSummaryRow],
    range: (DateTime<Utc>, DateTime<Utc>),
) -> ExpenseSummary {
    let mut by_category: Vec<ExpenseCategoryTotal> = vec![];
    let mut by_kind = ExpenseKindTotals {
        fixed: Decimal::ZERO,
        variable: Decimal::ZERO,
        unclassified: Decimal::ZERO,
    };
    let mut total = Decimal::ZERO;
    for row in rows {
        if !(row.expense_date >= range.0 && row.expense_date <= range.1) {
            continue;
        }
        let amount = row.amount + row.tax_amount;
        total += amount;
        match row.category.expense_kind.as_str() {
            "fixed" => by_kind.fixed += amount,
            "variable" => by_kind.variable += amount,
            _ => by_kind.unclassified += amount,
        }
        match by_category
            .iter_mut()
            .find(|e| e.category_id == row.category.id)
        {
            Some(entry) => entry.total += amount,
            None => by_category.push(ExpenseCategoryTotal {
                category_id: row.category.id.clone(),
                name: row.category.name.clone(),
                expense_kind: row.category.expense_kind.clone(),
                total: amount,
            }),
        }
    }
    ExpenseSummary {
        total,
        by_category,
        by_kind,
    }
}

// ---------------------------------------------------------------------------
// Gap reasons (§2.5): name the missing/estimated ladder inputs.
// ---------------------------------------------------------------------------

/// The COGS-only gap reason. Gross Profit depends on netSales + COGS alone.
pub fn cogs_gap_reason(result: &PnlResult) -> String {
    let cov = &result.coverage;
    if cov.cogs.unavailable_units > Decimal::ZERO {
        return format!(
            "cost missing on {} unit(s) in {} line(s)",
            cov.cogs.unavailable_units, cov.cogs.unavailable_items
        );
    }
    if result.cogs.state == CostState::Estimated {
        return "some line costs are estimated, not actual".to_string();
    }
    String::new()
}

pub fn ladder_gap_reason(result: &PnlResult, ladder: CostState) -> String {
    let cov = &result.coverage;
    let mut gaps: Vec<String> = vec![];
    let cogs_gap = cogs_gap_reason(result);
    if !cogs_gap.is_empty() {
        gaps.push(cogs_gap);
    }
    if cov.shipping.unavailable_orders > 0 {
        gaps.push(format!(
            "shipping cost missing on {} recognised order(s)",
            cov.shipping.unavailable_orders
        ));
    } else if result.fulfillment_cost.state == CostState::Estimated {
        gaps.push(format!(
            "shipping cost estimated on {} order(s)",
            cov.shipping.estimated_orders
        ));
    }
    if cov.fees.without_fee > 0 {
        gaps.push(format!(
            "gateway fee missing on {} paid payment(s)",
            cov.fees.without_fee
        ));
    }
    if cov.marketing.undated_rows > 0 {
        gaps.push(format!(
            "{} marketing consumption(s) missing spendDate",
            cov.marketing.undated_rows
        ));
    }
    if gaps.is_empty() {
        return if ladder == CostState::Estimated {
            "estimated — see coverage".to_string()
        } else {
            "ladder inputs incomplete — see coverage".to_string()
        };
    }
    gaps.join("; ")
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::metric::TimelineEntry;
    use crate::settlement::{CodCollection, CodCollectionState};
    use crate::time::parse_timestamp;
    use rust_decimal_macros::dec;

    fn dt(s: &str) -> DateTime<Utc> {
        parse_timestamp(s).unwrap()
    }

    fn range() -> (DateTime<Utc>, DateTime<Utc>) {
        (
            dt("2026-09-01T00:00:00+06:00"),
            dt("2026-09-30T17:59:59.999Z"),
        )
    }

    fn delivered_at(ts: &str) -> Vec<TimelineEntry> {
        vec![TimelineEntry::from_raw("Delivered", ts)]
    }

    fn item(price: Decimal, quantity: Decimal) -> PnlItemInput {
        PnlItemInput {
            product_id: Some("p1".to_string()),
            variant_id: None,
            price,
            quantity,
            cost_snapshot: Some(dec!(60)),
            cost_type: Some(PnlCostType::Actual),
            is_manual: false,
            manual_name: None,
            addon_amount: Decimal::ZERO,
            addon_cost_amount: Decimal::ZERO,
        }
    }

    fn base_order() -> PnlOrderInput {
        PnlOrderInput {
            id: "o1".to_string(),
            total: dec!(1000),
            subtotal: dec!(1000),
            shipping_charge: dec!(80),
            discount: Decimal::ZERO,
            discount_type: DiscountType::Flat,
            status: "Delivered".to_string(),
            timeline: delivered_at("2026-09-10T10:00:00+06:00"),
            dispatch_delivered_at: None,
            created_at: None,
            payment_option_type: Some("FULL_PAYMENT".to_string()),
            shipping_cost: None,
            shipping_cost_source: None,
            items: vec![item(dec!(500), dec!(2))],
            payments: vec![],
            refunds: vec![],
            received_returns: vec![],
            cod_collection: None,
        }
    }

    fn input(orders: Vec<PnlOrderInput>) -> PnlInput {
        PnlInput {
            range: range(),
            orders,
            booked_orders: vec![],
            cash_payments: vec![],
            consumptions: vec![],
            expenses: vec![],
        }
    }

    fn received(quantity: Decimal, at: &str, status: &str) -> ReceivedReturnEvent {
        ReceivedReturnEvent {
            id: format!("ret-{quantity}-{at}"),
            status: status.to_string(),
            received_at: Some(dt(at)),
            items: vec![crate::return_impact::ReceivedReturnLine {
                product_id: Some("p1".to_string()),
                variant_id: None,
                quantity,
                damaged_quantity: Decimal::ZERO,
                damage_log: vec![],
            }],
        }
    }

    fn approx(a: Decimal, b: Decimal) -> bool {
        (a - b).abs() < dec!(0.00001)
    }

    #[test]
    fn gross_sales_and_discounts() {
        // Multi-variant, multi-quantity.
        let mut o = base_order();
        o.items = vec![
            item(dec!(100), dec!(3)),
            PnlItemInput {
                cost_type: Some(PnlCostType::Estimated),
                ..item(dec!(250), dec!(2))
            },
        ];
        let r = compute_pnl(&input(vec![o])).unwrap();
        assert_eq!(r.gross_sales.amount, dec!(800));
        assert_eq!(r.cogs.amount, dec!(300));

        // Flat discount allocated proportionally.
        let mut o = base_order();
        o.discount = dec!(100);
        let r = compute_pnl(&input(vec![o])).unwrap();
        assert_eq!(r.discounts.amount, dec!(100));
        assert_eq!(r.net_sales.amount, r.gross_sales.amount - dec!(100));

        // Percentage discount derived from subtotal.
        let mut o = base_order();
        o.discount = dec!(10);
        o.discount_type = DiscountType::Percentage;
        let r = compute_pnl(&input(vec![o])).unwrap();
        assert_eq!(r.discounts.amount, dec!(100));

        // Shipping charge never inside Gross Sales (F10).
        let mut o = base_order();
        o.shipping_charge = dec!(5000);
        let r = compute_pnl(&input(vec![o])).unwrap();
        assert_eq!(r.gross_sales.amount, dec!(1000));
    }

    #[test]
    fn recognition_gate_and_dating() {
        // Pre-delivery ignored (D4).
        let mut o = base_order();
        o.id = "o2".to_string();
        o.status = "Confirmed".to_string();
        o.timeline = vec![TimelineEntry::from_raw(
            "Confirmed",
            "2026-09-10T10:00:00+06:00",
        )];
        o.items = vec![item(dec!(999), dec!(9))];
        let r = compute_pnl(&input(vec![o])).unwrap();
        assert_eq!(r.gross_sales.amount, dec!(0));
        assert_eq!(r.recognised_orders, 0);

        // Revenue dated at the Delivered transition, not createdAt.
        let mut o = base_order();
        o.timeline = delivered_at("2026-09-05T10:00:00+06:00");
        assert_eq!(
            compute_pnl(&input(vec![o.clone()]))
                .unwrap()
                .recognised_orders,
            1
        );
        o.timeline = delivered_at("2026-08-05T10:00:00+06:00");
        let r = compute_pnl(&input(vec![o])).unwrap();
        assert_eq!(r.recognised_orders, 0);
        assert_eq!(r.gross_sales.amount, dec!(0));
    }

    #[test]
    fn returns_and_refunds_d7() {
        let returned_timeline = vec![
            TimelineEntry::from_raw("Delivered", "2026-09-05T10:00:00+06:00"),
            TimelineEntry::from_raw("Returned", "2026-09-20T10:00:00+06:00"),
        ];
        // Delivered-then-returned reverses at the return event date.
        let mut o = base_order();
        o.timeline = returned_timeline.clone();
        let r = compute_pnl(&input(vec![o])).unwrap();
        assert_eq!(r.returns.amount, dec!(1000));
        assert_eq!(r.returned_cogs.amount, dec!(120));

        // Return-before-delivery: no reversal (F9).
        let mut o = base_order();
        o.status = "Returned".to_string();
        o.timeline = vec![
            TimelineEntry::from_raw("Shipping", "2026-09-05T10:00:00+06:00"),
            TimelineEntry::from_raw("Returned", "2026-09-20T10:00:00+06:00"),
        ];
        let r = compute_pnl(&input(vec![o])).unwrap();
        assert_eq!(r.returns.amount, dec!(0));
        assert_eq!(r.gross_sales.amount, dec!(0));

        // Refund on delivered non-returned: the single reversal.
        let mut o = base_order();
        o.refunds = vec![PnlRefundInput {
            amount: dec!(200),
            status: "completed".to_string(),
            processed_at: Some(dt("2026-09-21T10:00:00+06:00")),
            created_at: dt("2026-09-21T10:00:00+06:00"),
        }];
        let r = compute_pnl(&input(vec![o])).unwrap();
        assert_eq!(r.refunds_reversal.amount, dec!(200));
        assert_eq!(r.informational_refunds, dec!(0));

        // Refund on delivered+returned: informational, no double reversal.
        let mut o = base_order();
        o.timeline = returned_timeline.clone();
        o.refunds = vec![PnlRefundInput {
            amount: dec!(1000),
            status: "completed".to_string(),
            processed_at: Some(dt("2026-09-22T10:00:00+06:00")),
            created_at: dt("2026-09-22T10:00:00+06:00"),
        }];
        let r = compute_pnl(&input(vec![o])).unwrap();
        assert_eq!(r.returns.amount, dec!(1000));
        assert_eq!(r.refunds_reversal.amount, dec!(0));
        assert_eq!(r.informational_refunds, dec!(1000));

        // Refunds on never-delivered orders: not ladder reversals, but
        // counted in Total Refunds (informational).
        let mut o = base_order();
        o.status = "Cancelled".to_string();
        o.timeline = vec![TimelineEntry::from_raw(
            "Cancelled",
            "2026-09-10T10:00:00+06:00",
        )];
        o.refunds = vec![PnlRefundInput {
            amount: dec!(300),
            status: "completed".to_string(),
            processed_at: Some(dt("2026-09-21T10:00:00+06:00")),
            created_at: dt("2026-09-21T10:00:00+06:00"),
        }];
        let r = compute_pnl(&input(vec![o])).unwrap();
        assert_eq!(r.refunds_reversal.amount, dec!(0));
        assert_eq!(r.informational_refunds, dec!(300));

        // Cross-period returns stay out of the delivery period.
        let mut o = base_order();
        o.timeline = vec![
            TimelineEntry::from_raw("Delivered", "2026-08-05T10:00:00+06:00"),
            TimelineEntry::from_raw("Returned", "2026-09-20T10:00:00+06:00"),
        ];
        let r = compute_pnl(&input(vec![o])).unwrap();
        assert_eq!(r.gross_sales.amount, dec!(0));
        assert_eq!(r.returns.amount, dec!(1000));
    }

    #[test]
    fn cogs_states_never_standard_cost() {
        let mut o = base_order();
        o.items = vec![
            PnlItemInput {
                price: dec!(100),
                quantity: dec!(1),
                cost_snapshot: Some(dec!(40)),
                cost_type: Some(PnlCostType::Actual),
                ..item(dec!(100), dec!(1))
            },
            PnlItemInput {
                price: dec!(100),
                quantity: dec!(2),
                cost_snapshot: Some(dec!(50)),
                cost_type: Some(PnlCostType::Estimated),
                ..item(dec!(100), dec!(2))
            },
            PnlItemInput {
                price: dec!(100),
                quantity: dec!(3),
                cost_snapshot: None,
                cost_type: None,
                ..item(dec!(100), dec!(3))
            },
        ];
        let r = compute_pnl(&input(vec![o])).unwrap();
        assert_eq!(r.cogs.amount, dec!(140));
        assert_eq!(r.cogs.state, CostState::Unavailable);
        assert_eq!(r.coverage.cogs.unavailable_units, dec!(3));
        assert!(approx(r.coverage.cogs.actual_pct, dec!(100) / dec!(6)));

        // All-actual COGS.
        let r = compute_pnl(&input(vec![base_order()])).unwrap();
        assert_eq!(r.cogs.state, CostState::Actual);
        assert_eq!(r.coverage.cogs.unavailable_units, dec!(0));
    }

    #[test]
    fn fulfillment_fees_marketing_expenses() {
        // Manual / courier_default / missing fulfillment states.
        let mut a = base_order();
        a.id = "a".to_string();
        a.shipping_cost = Some(dec!(60));
        a.shipping_cost_source = Some(FulfillmentCostSource::Manual);
        let mut b = base_order();
        b.id = "b".to_string();
        b.shipping_cost = Some(dec!(70));
        b.shipping_cost_source = Some(FulfillmentCostSource::CourierDefault);
        let mut c = base_order();
        c.id = "c".to_string();
        let r = compute_pnl(&input(vec![a, b, c])).unwrap();
        assert_eq!(r.fulfillment_cost.amount, dec!(130));
        assert_eq!(r.fulfillment_cost.state, CostState::Unavailable);
        assert_eq!(r.coverage.shipping.actual_orders, 1);
        assert_eq!(r.coverage.shipping.estimated_orders, 1);
        assert_eq!(r.coverage.shipping.unavailable_orders, 1);

        // Zero manual cost is actual zero, not missing.
        let mut o = base_order();
        o.shipping_cost = Some(dec!(0));
        o.shipping_cost_source = Some(FulfillmentCostSource::Manual);
        let r = compute_pnl(&input(vec![o])).unwrap();
        assert_eq!(r.fulfillment_cost.amount, dec!(0));
        assert_eq!(r.fulfillment_cost.state, CostState::Actual);

        // PAID fees counted once; FAILED drops out.
        let mut o = base_order();
        o.payments = vec![
            PnlPaymentInput {
                amount: dec!(600),
                status: "PAID".to_string(),
                gateway_code: "bkash".to_string(),
                fee_amount: Some(dec!(12)),
                created_at: dt("2026-09-11T10:00:00+06:00"),
            },
            PnlPaymentInput {
                amount: dec!(400),
                status: "PAID".to_string(),
                gateway_code: "nagad".to_string(),
                fee_amount: Some(dec!(8)),
                created_at: dt("2026-09-12T10:00:00+06:00"),
            },
            PnlPaymentInput {
                amount: dec!(400),
                status: "FAILED".to_string(),
                gateway_code: "nagad".to_string(),
                fee_amount: Some(dec!(8)),
                created_at: dt("2026-09-13T10:00:00+06:00"),
            },
        ];
        let r = compute_pnl(&input(vec![o])).unwrap();
        assert_eq!(r.payment_fees.amount, dec!(20));
        assert_eq!(r.coverage.fees.paid_payments, 2);
        assert_eq!(r.coverage.fees.with_fee, 2);
        assert_eq!(r.coverage.fees.without_fee, 0);

        // Missing fee: unavailable without zero-filling.
        let mut o = base_order();
        o.payments = vec![PnlPaymentInput {
            amount: dec!(1000),
            status: "PAID".to_string(),
            gateway_code: "bkash".to_string(),
            fee_amount: None,
            created_at: dt("2026-09-11T10:00:00+06:00"),
        }];
        let r = compute_pnl(&input(vec![o])).unwrap();
        assert_eq!(r.payment_fees.amount, dec!(0));
        assert_eq!(r.payment_fees.state, CostState::Unavailable);
        assert_eq!(r.coverage.fees.without_fee, 1);
    }

    #[test]
    fn marketing_and_expenses() {
        let mut inp = input(vec![base_order()]);
        inp.consumptions = vec![
            MarketingConsumptionRow {
                calculated_cost: dec!(500),
                spend_date: Some(dt("2026-09-10T00:00:00Z")),
            },
            MarketingConsumptionRow {
                calculated_cost: dec!(300),
                spend_date: None,
            },
        ];
        let r = compute_pnl(&inp).unwrap();
        assert_eq!(r.marketing_cost.amount, dec!(500));
        assert_eq!(r.marketing_cost.state, CostState::Unavailable);
        assert_eq!(r.coverage.marketing.dated_rows, 1);
        assert_eq!(r.coverage.marketing.undated_rows, 1);
        assert_eq!(r.coverage.marketing.dated_amount, dec!(500));
        assert_eq!(r.coverage.marketing.undated_amount, dec!(300));

        // Operating expenses by expenseDate with tax; August excluded.
        let mut inp = input(vec![base_order()]);
        inp.expenses = vec![
            PnlExpenseInput {
                amount: dec!(1000),
                tax_amount: dec!(150),
                expense_date: dt("2026-09-10T00:00:00Z"),
            },
            PnlExpenseInput {
                amount: dec!(500),
                tax_amount: dec!(0),
                expense_date: dt("2026-08-10T00:00:00Z"),
            },
        ];
        let r = compute_pnl(&inp).unwrap();
        assert_eq!(r.operating_expenses.amount, dec!(1150));
    }

    #[test]
    fn bridge_d12() {
        let mut inp = input(vec![{
            let mut o = base_order();
            o.shipping_cost = Some(dec!(60));
            o.shipping_cost_source = Some(FulfillmentCostSource::Manual);
            o
        }]);
        inp.consumptions = vec![MarketingConsumptionRow {
            calculated_cost: dec!(100),
            spend_date: Some(dt("2026-09-10T00:00:00Z")),
        }];
        inp.expenses = vec![PnlExpenseInput {
            amount: dec!(50),
            tax_amount: Decimal::ZERO,
            expense_date: dt("2026-09-10T00:00:00Z"),
        }];
        let r = compute_pnl(&inp).unwrap();
        // TBC == CP + DCR; net profit == TBC − opex == operating profit.
        assert_eq!(
            r.bridge.total_business_contribution,
            r.contribution_profit.amount + r.bridge.delivery_charge_retained
        );
        assert_eq!(
            r.bridge.net_profit,
            r.bridge.total_business_contribution - r.operating_expenses.amount
        );
        assert_eq!(r.net_profit.amount, r.bridge.net_profit);
        assert_eq!(r.operating_profit.amount, r.bridge.net_profit);
        // Restated form (NS − COGS − PF − MK) + FM == TBC.
        let restated =
            r.net_sales.amount - r.cogs.amount - r.payment_fees.amount - r.marketing_cost.amount
                + r.bridge.fulfillment_margin;
        assert!(approx(restated, r.bridge.total_business_contribution));
        // Online DCR: retained shipping charge 80 (no refunds).
        assert_eq!(r.bridge.delivery_charge_retained, dec!(80));
        // Other Costs not_applicable.
        assert_eq!(r.other_costs.value, None);
        assert_eq!(r.other_costs.state, CostState::NotApplicable);
        // Null margins when Net Sales <= 0.
        let r = compute_pnl(&input(vec![])).unwrap();
        assert_eq!(r.margins.net, None);
        assert_eq!(r.margins.gross, None);
    }

    #[test]
    fn cod_dcr_honesty() {
        // COD without settlement: DCR unavailable, charge excluded.
        let mut o = base_order();
        o.payment_option_type = Some("CASH_ON_DELIVERY".to_string());
        o.shipping_cost = Some(dec!(60));
        o.shipping_cost_source = Some(FulfillmentCostSource::Manual);
        let r = compute_pnl(&input(vec![o])).unwrap();
        assert_eq!(
            r.bridge.delivery_charge_retained_state,
            CostState::Unavailable
        );
        assert_eq!(r.bridge.cod_recognised_orders, 1);
        assert_eq!(r.bridge.excluded_cod_shipping_charge, dec!(80));
        assert_eq!(r.coverage.delivery.collection_unavailable_orders, 1);

        // COD with actual settlement: DCR claimed, courier cost once.
        let mut o = base_order();
        o.payment_option_type = Some("CASH_ON_DELIVERY".to_string());
        o.shipping_cost = Some(dec!(80));
        o.cod_collection = Some(CodCollection {
            state: CodCollectionState::Actual,
            amount_collected: Some(dec!(1000)),
            amount_retained: Some(dec!(920)),
            delivery_charge_retained: Some(dec!(80)),
            fulfillment_margin: Some(dec!(-40)),
            reason: None,
        });
        let r = compute_pnl(&input(vec![o])).unwrap();
        assert_eq!(r.bridge.delivery_charge_retained, dec!(80));
        assert_eq!(r.bridge.delivery_charge_retained_state, CostState::Actual);
        assert_eq!(r.bridge.cod_settled_orders, 1);
        assert_eq!(r.bridge.cod_unsettled_orders, 0);
        assert_eq!(r.fulfillment_cost.amount, dec!(80));
    }

    #[test]
    fn lenses_and_strip() {
        let mut inp = input(vec![base_order()]);
        inp.booked_orders = vec![
            PnlBookedOrder {
                created_at: dt("2026-09-05T10:00:00+06:00"),
                total: dec!(1000),
            },
            PnlBookedOrder {
                created_at: dt("2026-09-06T10:00:00+06:00"),
                total: dec!(500),
            },
        ];
        inp.cash_payments = vec![PnlPaymentInput {
            amount: dec!(1000),
            status: "PAID".to_string(),
            gateway_code: "bkash".to_string(),
            fee_amount: None,
            created_at: dt("2026-09-11T10:00:00+06:00"),
        }];
        let r = compute_pnl(&inp).unwrap();
        assert_eq!(r.lenses.booked, dec!(1500));
        assert_eq!(r.lenses.recognised, r.net_sales.amount);
        assert_eq!(r.lenses.cash_collected, dec!(1000));

        // Date-source mix + undated deliveries.
        let mut o2 = base_order();
        o2.id = "o2".to_string();
        o2.timeline = vec![];
        o2.dispatch_delivered_at = Some(dt("2026-09-12T10:00:00+06:00"));
        let mut o3 = base_order();
        o3.id = "o3".to_string();
        o3.timeline = vec![TimelineEntry::from_raw("Delivered", "not-a-date")];
        let r = compute_pnl(&input(vec![base_order(), o2, o3])).unwrap();
        assert_eq!(r.strip.date_source_mix.timeline, 1);
        assert_eq!(r.strip.date_source_mix.dispatch, 1);
        assert_eq!(r.strip.undated_deliveries, 1);
        assert_eq!(r.recognised_orders, 2);
    }

    #[test]
    fn manual_lines_workstream_c() {
        // Manual line WITH a staff cost.
        let mut o = base_order();
        o.subtotal = dec!(300);
        o.total = dec!(300);
        o.items = vec![PnlItemInput {
            product_id: None,
            is_manual: true,
            manual_name: Some("Gift wrapping".to_string()),
            price: dec!(150),
            quantity: dec!(2),
            cost_snapshot: Some(dec!(90)),
            cost_type: Some(PnlCostType::Actual),
            variant_id: None,
            addon_amount: Decimal::ZERO,
            addon_cost_amount: Decimal::ZERO,
        }];
        let r = compute_pnl(&input(vec![o])).unwrap();
        assert_eq!(r.gross_sales.amount, dec!(300));
        assert_eq!(r.cogs.amount, dec!(180));
        assert_eq!(r.gross_profit.amount, dec!(120));
        assert_eq!(r.cost_not_set.lines, 0);

        // Manual line WITHOUT a cost: COGS = full price, profit 0.
        let mut o = base_order();
        o.subtotal = dec!(300);
        o.total = dec!(300);
        o.items = vec![PnlItemInput {
            product_id: None,
            is_manual: true,
            manual_name: Some("Gift wrapping".to_string()),
            price: dec!(150),
            quantity: dec!(2),
            cost_snapshot: Some(dec!(150)),
            cost_type: Some(PnlCostType::NotSet),
            variant_id: None,
            addon_amount: Decimal::ZERO,
            addon_cost_amount: Decimal::ZERO,
        }];
        let r = compute_pnl(&input(vec![o])).unwrap();
        assert_eq!(r.gross_sales.amount, dec!(300));
        assert_eq!(r.cogs.amount, dec!(300));
        assert_eq!(r.gross_profit.amount, dec!(0));
        assert_eq!(r.cost_not_set.units, dec!(2));
        assert_eq!(r.cost_not_set.amount, dec!(300));
        assert_eq!(r.cost_not_set.lines, 1);
        assert_ne!(r.cogs.state, CostState::Unavailable);
    }

    #[test]
    fn add_on_lines_q15() {
        let mut o = base_order();
        o.total = dec!(900);
        o.subtotal = dec!(900);
        o.items = vec![PnlItemInput {
            price: dec!(700),
            quantity: dec!(1),
            cost_snapshot: Some(dec!(350)),
            cost_type: Some(PnlCostType::Actual),
            addon_amount: dec!(200),
            addon_cost_amount: dec!(70),
            ..item(dec!(700), dec!(1))
        }];
        let r = compute_pnl(&input(vec![o])).unwrap();
        assert_eq!(r.gross_sales.amount, dec!(900));
        assert_eq!(r.net_sales.amount, dec!(900));
        assert_eq!(r.cogs.amount, dec!(420));
        assert_eq!(r.gross_profit.amount, dec!(480));
    }

    #[test]
    fn received_partial_returns() {
        // Deducts the received item value and reverses its COGS.
        let mut o = base_order();
        o.received_returns = vec![received(dec!(1), "2026-09-15T10:00:00+06:00", "RESTOCKED")];
        let r = compute_pnl(&input(vec![o])).unwrap();
        assert_eq!(r.returns.amount, dec!(500));
        assert_eq!(r.returns.received_amount, dec!(500));
        assert_eq!(r.return_received_events, 1);
        assert_eq!(r.net_sales.amount, dec!(500));
        assert_eq!(r.returned_cogs.amount, dec!(60));
        assert_eq!(r.cogs.amount, dec!(60));
        assert_eq!(r.gross_profit.amount, dec!(440));

        // Created-but-not-received: nothing.
        let mut o = base_order();
        o.received_returns = vec![received(dec!(1), "2026-09-15T10:00:00+06:00", "REQUESTED")];
        let r = compute_pnl(&input(vec![o])).unwrap();
        assert_eq!(r.returns.amount, dec!(0));
        assert_eq!(r.net_sales.amount, dec!(1000));

        // Receipt outside the range: prior period never rewritten.
        let mut o = base_order();
        o.received_returns = vec![received(dec!(1), "2026-08-15T10:00:00+06:00", "RESTOCKED")];
        let r = compute_pnl(&input(vec![o])).unwrap();
        assert_eq!(r.returns.amount, dec!(0));

        // Whole-order reversal + received return: no double deduction (R12).
        let mut o = base_order();
        o.status = "Returned".to_string();
        o.timeline = vec![
            TimelineEntry::from_raw("Delivered", "2026-09-10T10:00:00+06:00"),
            TimelineEntry::from_raw("Returned", "2026-09-20T10:00:00+06:00"),
        ];
        o.received_returns = vec![received(dec!(1), "2026-09-20T10:00:00+06:00", "RESTOCKED")];
        let r = compute_pnl(&input(vec![o])).unwrap();
        assert_eq!(r.returns.amount, dec!(1000));
        assert_eq!(r.returns.received_amount, dec!(0));
        assert_eq!(r.return_events, 1);
        assert_eq!(r.returned_cogs.amount, dec!(120));

        // Undated received return: counted, never dated.
        let mut o = base_order();
        o.received_returns = vec![ReceivedReturnEvent {
            id: "u1".to_string(),
            status: "RECEIVED".to_string(),
            received_at: None,
            items: vec![crate::return_impact::ReceivedReturnLine {
                product_id: Some("p1".to_string()),
                variant_id: None,
                quantity: dec!(1),
                damaged_quantity: Decimal::ZERO,
                damage_log: vec![],
            }],
        }];
        let r = compute_pnl(&input(vec![o])).unwrap();
        assert_eq!(r.return_received_undated_events, 1);
        assert_eq!(r.returns.amount, dec!(0));
    }

    fn damaged_return(
        phase: crate::return_impact::ReturnDamagePhase,
        at: &str,
    ) -> ReceivedReturnEvent {
        ReceivedReturnEvent {
            id: format!("dmg-{at}"),
            status: "RESTOCKED".to_string(),
            received_at: Some(dt("2026-09-15T10:00:00+06:00")),
            items: vec![crate::return_impact::ReceivedReturnLine {
                product_id: Some("p1".to_string()),
                variant_id: None,
                quantity: dec!(2),
                damaged_quantity: dec!(1),
                damage_log: vec![crate::return_impact::ReturnDamageLogEntry {
                    qty: dec!(1),
                    at: Some(dt(at)),
                    phase,
                }],
            }],
        }
    }

    #[test]
    fn damaged_units() {
        // Receive-damaged: revenue deducted for both units, COGS reversed
        // for good units only; the damaged cost is NOT re-expensed here
        // (it stays a loss inside the reversal, damagedCogs 0).
        let mut o = base_order();
        o.received_returns = vec![damaged_return(
            crate::return_impact::ReturnDamagePhase::Receive,
            "2026-09-15T12:00:00+06:00",
        )];
        let r = compute_pnl(&input(vec![o])).unwrap();
        assert_eq!(r.returns.amount, dec!(1000));
        assert_eq!(r.returned_cogs.amount, dec!(60));
        assert_eq!(r.damaged_cogs.amount, dec!(0));
        assert_eq!(r.cogs.amount, dec!(60));

        // Later damage: re-expensed at its own date (same period).
        let mut o = base_order();
        o.received_returns = vec![damaged_return(
            crate::return_impact::ReturnDamagePhase::Later,
            "2026-09-25T12:00:00+06:00",
        )];
        let r = compute_pnl(&input(vec![o])).unwrap();
        assert_eq!(r.returned_cogs.amount, dec!(120));
        assert_eq!(r.damaged_cogs.amount, dec!(60));
        assert_eq!(r.cogs.amount, dec!(60));

        // Later damage in a later period: only the damage loss lands there.
        let october = (
            dt("2026-10-01T00:00:00+06:00"),
            dt("2026-10-31T23:59:59+06:00"),
        );
        let mut o = base_order();
        o.received_returns = vec![damaged_return(
            crate::return_impact::ReturnDamagePhase::Later,
            "2026-10-25T12:00:00+06:00",
        )];
        let mut inp = input(vec![o]);
        inp.range = october;
        let r = compute_pnl(&inp).unwrap();
        assert_eq!(r.recognised_orders, 0);
        assert_eq!(r.returned_cogs.amount, dec!(0));
        assert_eq!(r.damaged_cogs.amount, dec!(60));
        assert_eq!(r.cogs.amount, dec!(60));
    }

    fn partial_order() -> PnlOrderInput {
        let mut o = base_order();
        o.status = "Partial".to_string();
        o.timeline = vec![
            TimelineEntry::from_raw("Out for Delivery", "2026-09-18T10:00:00+06:00"),
            TimelineEntry::from_raw("Partial", "2026-09-20T10:00:00+06:00"),
        ];
        o.items = vec![item(dec!(500), dec!(3))];
        o
    }

    #[test]
    fn partial_delivery_kept_items() {
        // Kept 2 of 3: gross 1000, COGS 120, no Returns line.
        let mut o = partial_order();
        o.received_returns = vec![received(dec!(1), "2026-09-15T10:00:00+06:00", "RESTOCKED")];
        let r = compute_pnl(&input(vec![o])).unwrap();
        assert_eq!(r.recognised_orders, 1);
        assert_eq!(r.partial_recognition.orders, 1);
        assert_eq!(r.gross_sales.amount, dec!(1000));
        assert_eq!(r.net_sales.amount, dec!(1000));
        assert_eq!(r.cogs.amount, dec!(120));
        assert_eq!(r.returns.amount, dec!(0));
        assert_eq!(r.returns.partial_amount, dec!(500));

        // Discount apportioned to the kept share only (300 × 2/3 = 200).
        let mut o = partial_order();
        o.discount = dec!(300);
        o.received_returns = vec![received(dec!(1), "2026-09-15T10:00:00+06:00", "RESTOCKED")];
        let r = compute_pnl(&input(vec![o])).unwrap();
        assert_eq!(r.gross_sales.amount, dec!(1000));
        assert_eq!(r.discounts.amount, dec!(200));
        assert_eq!(r.net_sales.amount, dec!(800));

        // Undated Partial transition: unrecognised (W5).
        let mut o = partial_order();
        o.timeline = vec![TimelineEntry::from_raw("Partial", "not-a-date")];
        o.received_returns = vec![received(dec!(1), "2026-09-15T10:00:00+06:00", "RESTOCKED")];
        let r = compute_pnl(&input(vec![o])).unwrap();
        assert_eq!(r.recognised_orders, 0);
        assert_eq!(r.gross_sales.amount, dec!(0));

        // Two returned of three: kept 1.
        let mut o = partial_order();
        o.received_returns = vec![received(dec!(2), "2026-09-15T10:00:00+06:00", "RESTOCKED")];
        let r = compute_pnl(&input(vec![o])).unwrap();
        assert_eq!(r.gross_sales.amount, dec!(500));
        assert_eq!(r.returns.amount, dec!(0));
        assert_eq!(r.net_sales.amount, dec!(500));
    }

    #[test]
    fn parallel_matches_sequential_on_mixed_cohort() {
        // 600 orders > PARALLEL_MIN_ORDERS, mixed shapes: delivered,
        // cancelled, partial, returned, COD, discounted, fee-bearing.
        let mut orders = vec![];
        for i in 0..600u32 {
            let mut o = base_order();
            o.id = format!("o{i}");
            match i % 6 {
                0 => {}
                1 => {
                    o.status = "Cancelled".to_string();
                    o.timeline = vec![TimelineEntry::from_raw(
                        "Cancelled",
                        "2026-09-10T10:00:00+06:00",
                    )];
                }
                2 => {
                    o.status = "Partial".to_string();
                    o.timeline = vec![
                        TimelineEntry::from_raw("Out for Delivery", "2026-09-18T10:00:00+06:00"),
                        TimelineEntry::from_raw("Partial", "2026-09-20T10:00:00+06:00"),
                    ];
                    o.items = vec![item(dec!(500), dec!(3))];
                    o.received_returns =
                        vec![received(dec!(1), "2026-09-15T10:00:00+06:00", "RESTOCKED")];
                }
                3 => {
                    o.timeline = vec![
                        TimelineEntry::from_raw("Delivered", "2026-09-05T10:00:00+06:00"),
                        TimelineEntry::from_raw("Returned", "2026-09-20T10:00:00+06:00"),
                    ];
                }
                4 => {
                    o.payment_option_type = Some("CASH_ON_DELIVERY".to_string());
                    o.shipping_cost = Some(dec!(60));
                    o.shipping_cost_source = Some(FulfillmentCostSource::Manual);
                }
                _ => {
                    o.discount = dec!(100);
                    o.payments = vec![PnlPaymentInput {
                        amount: dec!(900),
                        status: "PAID".to_string(),
                        gateway_code: "bkash".to_string(),
                        fee_amount: Some(dec!(18)),
                        created_at: dt("2026-09-11T10:00:00+06:00"),
                    }];
                }
            }
            orders.push(o);
        }
        let inp = input(orders);
        let seq = compute_pnl(&inp).unwrap();
        let par = compute_pnl_parallel(&inp).unwrap();
        assert_eq!(par, seq);
        // And the parallel path actually ran (cohort above the threshold).
        assert!(inp.orders.len() >= PARALLEL_MIN_ORDERS);
        assert_eq!(seq.recognised_orders, 500);
    }

    #[test]
    fn expense_summary() {
        let rows = vec![
            ExpenseSummaryRow {
                amount: dec!(1000),
                tax_amount: dec!(150),
                expense_date: dt("2026-09-10T00:00:00Z"),
                category: ExpenseCategory {
                    id: "c1".to_string(),
                    name: "Rent".to_string(),
                    expense_kind: "fixed".to_string(),
                },
            },
            ExpenseSummaryRow {
                amount: dec!(500),
                tax_amount: dec!(0),
                expense_date: dt("2026-08-10T00:00:00Z"),
                category: ExpenseCategory {
                    id: "c1".to_string(),
                    name: "Rent".to_string(),
                    expense_kind: "fixed".to_string(),
                },
            },
            ExpenseSummaryRow {
                amount: dec!(200),
                tax_amount: dec!(0),
                expense_date: dt("2026-09-12T00:00:00Z"),
                category: ExpenseCategory {
                    id: "c2".to_string(),
                    name: "Ads".to_string(),
                    expense_kind: "variable".to_string(),
                },
            },
        ];
        let s = summarise_expenses(&rows, range());
        assert_eq!(s.total, dec!(1350));
        assert_eq!(s.by_category.len(), 2);
        assert_eq!(s.by_category[0].category_id, "c1");
        assert_eq!(s.by_category[0].total, dec!(1150));
        assert_eq!(s.by_kind.fixed, dec!(1150));
        assert_eq!(s.by_kind.variable, dec!(200));
        assert_eq!(s.by_kind.unclassified, dec!(0));
    }

    #[test]
    fn gap_reasons_name_the_missing_input() {
        let r = compute_pnl(&input(vec![base_order()])).unwrap();
        // Base order: no shipping cost recorded → shipping gap named.
        let reason = ladder_gap_reason(&r, CostState::Unavailable);
        assert!(reason.contains("shipping cost missing"), "{reason}");
        assert_eq!(cogs_gap_reason(&r), "");
    }
}
