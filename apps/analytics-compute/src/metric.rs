//! The metric & financial contract — pure port of
//! `apps/backend/src/business-analytics/metric-contract.ts` (783 lines).
//!
//! The ONLY home for: lifecycle status sets, the Delivered recognition gate,
//! the return/refund crossover predicate (D7), cost states, movement
//! thresholds, shipping-refund inference, the TBC bridge formula (D12) and
//! COD/marketing strictness (D10, D11). Pure functions only — no DB, no
//! Nest wiring — exactly like the TS source.
//!
//! ## Money
//! All amounts are `rust_decimal::Decimal`. The TS code sums floats and
//! rounds with `round2`; this port is exact to the paisa. The one place TS
//! was already exact — `allocateDiscount` (integer cents, leftover-cent
//! largest-remainder rule) — is reproduced cent-for-cent; see that
//! function's docs for the float-dust difference (TS `+1e-9` epsilon).

use crate::error::ComputeError;
use crate::money::{from_cents, to_cents};
use chrono::{DateTime, Utc};
use rust_decimal::prelude::ToPrimitive;
use rust_decimal::Decimal;
use serde::{Deserialize, Serialize};

// ---------------------------------------------------------------------------
// Lifecycle vocabulary (§1.3)
// ---------------------------------------------------------------------------

/// The 16 known order statuses, in TS `ORDER_STATUSES` order.
pub const ORDER_STATUSES: [&str; 16] = [
    "Pending",
    "Payment Pending",
    "Payment Verifying",
    "Hold",
    "Recall",
    "No Response",
    "Confirmed",
    "Packed",
    "Packing Hold",
    "Shipping",
    "Delivered",
    "Partial",
    "Return Pending",
    "Returned",
    "Damaged",
    "Cancelled",
];

/// Recognition group per §1.3. `Conditional` resolves via prior delivery.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum RecognitionGroup {
    PreFulfilment,
    InFulfilment,
    Recognised,
    UnrecognisedFlagged,
    Conditional,
    Never,
}

/// (`is_final`, `group`) per status — the TS `STATUS_META` table.
fn status_meta(status: &str) -> Option<(bool, RecognitionGroup)> {
    use RecognitionGroup::*;
    Some(match status {
        "Pending" | "Payment Pending" | "Payment Verifying" | "Hold" | "Recall" | "No Response" => {
            (false, PreFulfilment)
        }
        "Confirmed" | "Packed" | "Packing Hold" | "Shipping" => (false, InFulfilment),
        "Delivered" => (true, Recognised),
        "Partial" => (false, UnrecognisedFlagged),
        "Return Pending" => (false, Conditional),
        "Returned" | "Damaged" => (true, Conditional),
        "Cancelled" => (true, Never),
        _ => return None,
    })
}

fn lookup_status(status: &str) -> Result<(bool, RecognitionGroup), ComputeError> {
    status_meta(status).ok_or_else(|| ComputeError::UnknownStatus(status.to_string()))
}

/// TS `isFinalStatus` — throws on unknown status.
pub fn is_final_status(status: &str) -> Result<bool, ComputeError> {
    Ok(lookup_status(status)?.0)
}

/// TS `recognitionGroup` — throws on unknown status.
pub fn recognition_group(status: &str) -> Result<RecognitionGroup, ComputeError> {
    Ok(lookup_status(status)?.1)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ConditionalRecognition {
    Recognised,
    Reversed,
    Unrecognised,
}

pub fn resolve_conditional_recognition(
    status: &str,
    has_prior_delivery: bool,
) -> Result<ConditionalRecognition, ComputeError> {
    use ConditionalRecognition::*;
    if status == "Return Pending" {
        return Ok(if has_prior_delivery {
            Recognised
        } else {
            Unrecognised
        });
    }
    if status == "Returned" || status == "Damaged" {
        return Ok(if has_prior_delivery {
            Reversed
        } else {
            Unrecognised
        });
    }
    Ok(if is_revenue_recognised(status, has_prior_delivery)? {
        Recognised
    } else {
        Unrecognised
    })
}

/// D4: revenue is recognised at Delivered (or via a recognised conditional).
/// TS `isRevenueRecognised` — throws on unknown status.
pub fn is_revenue_recognised(status: &str, has_prior_delivery: bool) -> Result<bool, ComputeError> {
    let group = recognition_group(status)?;
    if group == RecognitionGroup::Recognised {
        return Ok(true);
    }
    if group == RecognitionGroup::Conditional {
        return Ok(resolve_conditional_recognition(status, has_prior_delivery)?
            != ConditionalRecognition::Unrecognised);
    }
    Ok(false)
}

// ---------------------------------------------------------------------------
// Revenue event (§2.1)
// ---------------------------------------------------------------------------

/// Canonical timeline entry shape mirrors `Order.timeline`
/// (`{ status, timestamp }`). `timestamp: None` is the Rust spelling of a
/// missing/unparseable timestamp — it is ignored by transition scans, never
/// an Invalid Date.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct TimelineEntry {
    pub status: String,
    pub timestamp: Option<DateTime<Utc>>,
}

impl TimelineEntry {
    pub fn new(status: impl Into<String>, timestamp: Option<DateTime<Utc>>) -> Self {
        Self {
            status: status.into(),
            timestamp,
        }
    }

    /// Build from a raw timestamp string; unparseable → `timestamp: None`
    /// (TS: `new Date('not-a-date')` → Invalid Date → coerced to null).
    pub fn from_raw(status: impl Into<String>, timestamp: &str) -> Self {
        Self {
            status: status.into(),
            timestamp: crate::time::parse_timestamp(timestamp),
        }
    }
}

fn valid_time(e: &TimelineEntry) -> Option<i64> {
    e.timestamp.map(|d| d.timestamp_millis())
}

/// Latest-timestamp-wins among matching transitions; ties break toward the
/// later timeline entry. Entries with unparseable timestamps are ignored.
fn latest_transition<'a>(
    timeline: &'a [TimelineEntry],
    statuses: &[&str],
) -> Option<&'a TimelineEntry> {
    let mut best: Option<&TimelineEntry> = None;
    let mut best_time = i64::MIN;
    for e in timeline {
        if !statuses.contains(&e.status.as_str()) {
            continue;
        }
        let t = match valid_time(e) {
            Some(t) => t,
            None => continue,
        };
        if t >= best_time {
            best = Some(e);
            best_time = t;
        }
    }
    best
}

/// Revenue event date = the LATEST Delivered transition timestamp.
pub fn find_delivered_transition(timeline: &[TimelineEntry]) -> Option<&TimelineEntry> {
    latest_transition(timeline, &["Delivered"])
}

/// Return transition = the LATEST Returned/Damaged transition.
pub fn find_return_transition(timeline: &[TimelineEntry]) -> Option<&TimelineEntry> {
    latest_transition(timeline, &["Returned", "Damaged"])
}

/// Statuses whose presence claims a delivery happened (undated if no date).
const DELIVERY_CLAIMING_STATUSES: [&str; 3] = ["Delivered", "Returned", "Damaged"];

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum RevenueDateSource {
    Timeline,
    Dispatch,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct RevenueEvent {
    pub recognised: bool,
    pub revenue_date: Option<DateTime<Utc>>,
    pub revenue_date_source: Option<RevenueDateSource>,
    pub undated_delivery: bool,
}

pub struct RevenueEventInput<'a> {
    pub timeline: &'a [TimelineEntry],
    pub dispatch_delivered_at: Option<DateTime<Utc>>,
    pub current_status: Option<&'a str>,
}

pub fn resolve_revenue_event(input: &RevenueEventInput<'_>) -> RevenueEvent {
    if let Some(via_timeline) = find_delivered_transition(input.timeline) {
        if let Some(at) = via_timeline.timestamp {
            return RevenueEvent {
                recognised: true,
                revenue_date: Some(at),
                revenue_date_source: Some(RevenueDateSource::Timeline),
                undated_delivery: false,
            };
        }
    }
    if let Some(via_dispatch) = input.dispatch_delivered_at {
        return RevenueEvent {
            recognised: true,
            revenue_date: Some(via_dispatch),
            revenue_date_source: Some(RevenueDateSource::Dispatch),
            undated_delivery: false,
        };
    }
    let claims_delivery = input
        .current_status
        .map(|s| DELIVERY_CLAIMING_STATUSES.contains(&s))
        .unwrap_or(false)
        || input
            .timeline
            .iter()
            .any(|e| DELIVERY_CLAIMING_STATUSES.contains(&e.status.as_str()));
    RevenueEvent {
        recognised: false,
        revenue_date: None,
        revenue_date_source: None,
        undated_delivery: claims_delivery,
    }
}

// ---------------------------------------------------------------------------
// Returns (§2.2, F9)
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ReturnResolution {
    pub has_return: bool,
    pub return_at: Option<DateTime<Utc>>,
    pub reverses_revenue: bool,
}

pub fn resolve_return(
    timeline: &[TimelineEntry],
    delivered_at: Option<DateTime<Utc>>,
) -> ReturnResolution {
    let transition = find_return_transition(timeline);
    match transition {
        None => {
            // A Returned/Damaged entry with an unparseable timestamp still
            // claims the return (undated) — counted, never dated, never a
            // reversal.
            let claims_return = timeline
                .iter()
                .any(|e| e.status == "Returned" || e.status == "Damaged");
            ReturnResolution {
                has_return: claims_return,
                return_at: None,
                reverses_revenue: false,
            }
        }
        Some(t) => {
            let return_at = t.timestamp;
            let reverses_revenue = match (delivered_at, return_at) {
                (Some(d), Some(r)) => r >= d,
                _ => false,
            };
            ReturnResolution {
                has_return: true,
                return_at,
                reverses_revenue,
            }
        }
    }
}

// ---------------------------------------------------------------------------
// Partial delivery recognition (kept-items revenue)
// ---------------------------------------------------------------------------

/// NOTE — this is deliberately NOT latest-timestamp-wins: TS
/// `findPartialTransition` scans the array backwards and returns the LAST
/// `Partial` entry in array order, whatever its timestamp. Reproduced
/// exactly (a status with no dated transition stays unrecognised — W5).
pub fn find_partial_transition(timeline: &[TimelineEntry]) -> Option<&TimelineEntry> {
    timeline.iter().rev().find(|e| e.status == "Partial")
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PartialRecognition {
    pub recognised: bool,
    pub partial_at: Option<DateTime<Utc>>,
}

pub fn resolve_partial_recognition(status: &str, timeline: &[TimelineEntry]) -> PartialRecognition {
    if status != "Partial" {
        return PartialRecognition {
            recognised: false,
            partial_at: None,
        };
    }
    match find_partial_transition(timeline) {
        None => PartialRecognition {
            recognised: false,
            partial_at: None,
        },
        Some(t) => {
            let partial_at = t.timestamp;
            PartialRecognition {
                recognised: partial_at.is_some(),
                partial_at,
            }
        }
    }
}

// ---------------------------------------------------------------------------
// Return/refund crossover predicate (D7)
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum RefundTreatment {
    Reversal,
    Informational,
    NotAReversal,
}

pub fn classify_refund(was_delivered: bool, was_returned: bool) -> RefundTreatment {
    if was_delivered && was_returned {
        return RefundTreatment::Informational;
    }
    if was_delivered && !was_returned {
        return RefundTreatment::Reversal;
    }
    RefundTreatment::NotAReversal
}

/// Each refund classifies independently (multi/partial refunds).
/// Length-only contract: refund elements are never inspected — only the
/// count determines the output length.
pub fn classify_refunds(
    was_delivered: bool,
    was_returned: bool,
    refund_count: usize,
) -> Vec<RefundTreatment> {
    (0..refund_count)
        .map(|_| classify_refund(was_delivered, was_returned))
        .collect()
}

/// R12 guard: true when an order would reverse twice.
pub fn has_double_reversal(in_returns: bool, treatment: RefundTreatment) -> bool {
    in_returns && treatment == RefundTreatment::Reversal
}

// ---------------------------------------------------------------------------
// Discount allocation (§2 single definition)
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct AllocatedLine {
    pub allocated: Decimal,
    pub net: Decimal,
}

/// Discount allocation (§2 single definition).
///
/// Rounding policy: proportional shares round to 2dp (paisa); leftover
/// cents distribute largest-remainder, so Σ allocated ==
/// min(discount, Σ gross) to the cent. Per-line clamp to lineGross
/// (discount overflow allocates full gross to every line).
/// Negative/non-finite grosses count as 0.
///
/// Port notes vs the TS float implementation:
/// * TS computes `raw = c * discountCents / grossSumCents` in `f64` and
///   floors `raw + 1e-9` to guard float dust (a true-integer raw landing
///   at `59.99999999999999`). `Decimal` division is exact, so a true
///   integer raw is exactly integral here and the epsilon is unnecessary
///   — the floors, the remainder order and the leftover distribution are
///   otherwise identical, including the stable sort (ties keep original
///   line order) and the `k < order.len() * 2` bonus-loop cap.
/// * `discount = +Infinity` in TS allocates every line in full. `Decimal`
///   cannot represent infinity: callers pass a discount `>=` the gross sum
///   for that case (the NestJS adapter maps non-finite JS discounts that
///   way); the overflow branch below then produces the identical result.
/// * Non-finite JS grosses map to 0 in the adapter before this call,
///   matching the TS `Number.isFinite(g)` clamp.
pub fn allocate_discount(line_grosses: &[Decimal], discount: Decimal) -> Vec<AllocatedLine> {
    let grosses: Vec<Decimal> = line_grosses
        .iter()
        .map(|&g| if g > Decimal::ZERO { g } else { Decimal::ZERO })
        .collect();
    let gross_cents: Vec<i64> = grosses.iter().map(|&g| to_cents(g)).collect();
    let gross_sum_cents: i64 = gross_cents.iter().sum();
    if !(gross_sum_cents > 0) || !(discount > Decimal::ZERO) {
        return grosses
            .iter()
            .map(|&g| AllocatedLine {
                allocated: Decimal::ZERO,
                net: from_cents(to_cents(g)),
            })
            .collect();
    }
    let discount_cents = to_cents(discount);
    if discount_cents >= gross_sum_cents {
        return gross_cents
            .iter()
            .map(|&c| AllocatedLine {
                allocated: from_cents(c),
                net: Decimal::ZERO,
            })
            .collect();
    }
    // Exact rational raws: raw_i = gross_i * discount / gross_sum.
    let raws: Vec<Decimal> = gross_cents
        .iter()
        .map(|&c| Decimal::from(c) * Decimal::from(discount_cents) / Decimal::from(gross_sum_cents))
        .collect();
    let floors: Vec<i64> = raws
        .iter()
        .map(|r| r.floor().to_i64().unwrap_or(0))
        .collect();
    // Largest-remainder order: frac desc, stable (ties keep line order —
    // Rust `sort_by` is stable, matching V8's stable `Array.sort`).
    let mut order: Vec<usize> = (0..raws.len()).collect();
    order.sort_by(|&a, &b| {
        let fa = raws[a] - raws[a].floor();
        let fb = raws[b] - raws[b].floor();
        fb.cmp(&fa)
    });
    let mut leftover: i64 = discount_cents - floors.iter().sum::<i64>();
    let mut bonus = vec![0i64; gross_cents.len()];
    // Cycle largest-remainder-first; capped so dust can't loop forever
    // (identical cap to TS: `k < order.length * 2`).
    let mut k = 0usize;
    while leftover > 0 && k < order.len() * 2 {
        let i = order[k % order.len()];
        // discountCents < grossSumCents ⇒ raw < gross ⇒ floor+1 never
        // exceeds gross.
        if floors[i] + bonus[i] < gross_cents[i] {
            bonus[i] += 1;
            leftover -= 1;
        }
        k += 1;
    }
    gross_cents
        .iter()
        .enumerate()
        .map(|(i, &c)| {
            let allocated_cents = (floors[i] + bonus[i]).min(c);
            AllocatedLine {
                allocated: from_cents(allocated_cents),
                net: from_cents(c - allocated_cents),
            }
        })
        .collect()
}

// ---------------------------------------------------------------------------
// Cost states (§2.3)
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum CostState {
    Actual,
    Estimated,
    Unavailable,
    NotApplicable,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum CogsCostType {
    Actual,
    Estimated,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum FulfillmentCostSource {
    Manual,
    CourierDefault,
    CourierInvoice,
}

/// COGS is never back-filled from current standardCost: a NULL snapshot is
/// `unavailable`, full stop.
pub fn cogs_line_state(
    cost_snapshot: Option<Decimal>,
    cost_type: Option<CogsCostType>,
) -> CostState {
    if cost_snapshot.is_none() {
        return CostState::Unavailable;
    }
    match cost_type {
        Some(CogsCostType::Actual) => CostState::Actual,
        Some(CogsCostType::Estimated) => CostState::Estimated,
        None => CostState::Unavailable,
    }
}

pub fn fulfillment_cost_state(
    shipping_cost: Option<Decimal>,
    shipping_cost_source: Option<FulfillmentCostSource>,
) -> CostState {
    if shipping_cost.is_none() {
        return CostState::Unavailable;
    }
    match shipping_cost_source {
        Some(FulfillmentCostSource::Manual) | Some(FulfillmentCostSource::CourierInvoice) => {
            CostState::Actual
        }
        Some(FulfillmentCostSource::CourierDefault) => CostState::Estimated,
        None => CostState::Unavailable,
    }
}

pub fn payment_fee_state(fee_amount: Option<Decimal>) -> CostState {
    if fee_amount.is_none() {
        CostState::Unavailable
    } else {
        CostState::Actual
    }
}

/// Other Costs has no data source (§2.5, limitation 5).
pub const OTHER_COSTS_STATE: CostState = CostState::NotApplicable;

// ---------------------------------------------------------------------------
// Marketing cost — spend date only (D5, D10)
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MarketingConsumptionRow {
    pub calculated_cost: Decimal,
    /// `None` covers both NULL spendDate and unparseable spendDate strings
    /// (both are "undated" in TS: counted, contribute 0 to the total).
    pub spend_date: Option<DateTime<Utc>>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct MarketingPeriodCost {
    /// Sum of dated rows inside [period_start, period_end]. Undated rows: 0.
    pub total: Decimal,
    pub dated_amount: Decimal,
    pub undated_amount: Decimal,
    pub dated_rows: u64,
    pub undated_rows: u64,
    pub state: CostState,
    /// Informational pointer to the fix-list. Excluded from every sum.
    /// TS: `{ label: 'spend-date fix-list reference only — not a financial
    /// period date', excludedFromTotal: true } | null`.
    pub has_estimated_reference: bool,
}

pub const MARKETING_ESTIMATED_REFERENCE_LABEL: &str =
    "spend-date fix-list reference only — not a financial period date";

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct MarketingIdentity {
    pub all_time_cost: Decimal,
    pub dated_cost: Decimal,
    pub undated_cost: Decimal,
}

pub fn marketing_period_cost(
    rows: &[MarketingConsumptionRow],
    period_start: DateTime<Utc>,
    period_end: DateTime<Utc>,
) -> Result<MarketingPeriodCost, ComputeError> {
    if period_end < period_start {
        return Err(ComputeError::InvalidMarketingRange {
            start: period_start.to_rfc3339(),
            end: period_end.to_rfc3339(),
        });
    }
    let mut dated_amount = Decimal::ZERO;
    let mut dated_rows = 0u64;
    let mut undated_amount = Decimal::ZERO;
    let mut undated_rows = 0u64;
    for row in rows {
        match row.spend_date {
            None => {
                undated_rows += 1;
                undated_amount += row.calculated_cost;
            }
            Some(at) => {
                if at >= period_start && at <= period_end {
                    dated_rows += 1;
                    dated_amount += row.calculated_cost;
                }
            }
        }
    }
    let undated = undated_rows > 0;
    Ok(MarketingPeriodCost {
        total: dated_amount,
        dated_amount,
        undated_amount,
        dated_rows,
        undated_rows,
        state: if undated {
            CostState::Unavailable
        } else {
            CostState::Actual
        },
        has_estimated_reference: undated,
    })
}

/// R17: all-time == dated + undated (date-independent identity).
pub fn marketing_identity_totals(rows: &[MarketingConsumptionRow]) -> MarketingIdentity {
    let mut dated_cost = Decimal::ZERO;
    let mut undated_cost = Decimal::ZERO;
    for row in rows {
        match row.spend_date {
            None => undated_cost += row.calculated_cost,
            Some(_) => dated_cost += row.calculated_cost,
        }
    }
    MarketingIdentity {
        all_time_cost: dated_cost + undated_cost,
        dated_cost,
        undated_cost,
    }
}

// ---------------------------------------------------------------------------
// Movement thresholds (§2.8 default policy)
// ---------------------------------------------------------------------------

pub const MOVEMENT_FAST_DOI_MAX: i64 = 30;
pub const MOVEMENT_SLOW_DOI_MIN: i64 = 90;
pub const MOVEMENT_RATIONALE: &str =
    "Default 30/90-day policy: Fast means the closing stock would turn within \
30 days of inventory; Slow means it would sit for more than 90 days. \
Dead is measured (0 units sold in period with stock on hand). \
Not a universal truth — the UI labels the policy.";

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum MovementClass {
    Dead,
    Fast,
    Slow,
    Normal,
}

/// Days of inventory. `Infinite` is the Rust spelling of TS
/// `Number.POSITIVE_INFINITY` (zero sales ⇒ infinite cover; the Dead rule
/// handles display).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DaysOfInventory {
    Finite(Decimal),
    Infinite,
}

/// Days of inventory: closing stock ÷ average daily sales over the period.
/// Zero sales ⇒ Infinite. Errors on negative inputs (TS throws).
/// Default period is 30 days.
pub fn compute_doi(
    units_sold: Decimal,
    closing_stock: Decimal,
    period_days: Option<Decimal>,
) -> Result<DaysOfInventory, ComputeError> {
    let period_days = period_days.unwrap_or(Decimal::new(30, 0));
    for (name, value) in [
        ("unitsSold", units_sold),
        ("closingStock", closing_stock),
        ("periodDays", period_days),
    ] {
        if value < Decimal::ZERO {
            return Err(ComputeError::InvalidDoiInput {
                field: match name {
                    "unitsSold" => "unitsSold",
                    "closingStock" => "closingStock",
                    _ => "periodDays",
                },
                value: value.to_string(),
            });
        }
    }
    if units_sold == Decimal::ZERO {
        return Ok(DaysOfInventory::Infinite);
    }
    Ok(DaysOfInventory::Finite(
        closing_stock * period_days / units_sold,
    ))
}

pub fn classify_movement(
    units_sold: Decimal,
    closing_stock: Decimal,
    doi: Option<DaysOfInventory>,
    period_days: Option<Decimal>,
) -> Result<MovementClass, ComputeError> {
    if units_sold == Decimal::ZERO && closing_stock > Decimal::ZERO {
        return Ok(MovementClass::Dead);
    }
    let doi = match doi {
        Some(d) => d,
        None => compute_doi(units_sold, closing_stock, period_days)?,
    };
    match doi {
        DaysOfInventory::Infinite => Ok(MovementClass::Slow),
        DaysOfInventory::Finite(d) => {
            if d < Decimal::ZERO {
                return Err(ComputeError::InvalidDoiInput {
                    field: "doi",
                    value: d.to_string(),
                });
            }
            if d <= Decimal::new(MOVEMENT_FAST_DOI_MAX, 0) {
                Ok(MovementClass::Fast)
            } else if d > Decimal::new(MOVEMENT_SLOW_DOI_MIN, 0) {
                Ok(MovementClass::Slow)
            } else {
                Ok(MovementClass::Normal)
            }
        }
    }
}

// ---------------------------------------------------------------------------
// Shipping-refund inference (§2.10.2, online-collected orders only)
// ---------------------------------------------------------------------------

pub const NO_COURIER_SETTLEMENT_SOURCE: &str = "no_courier_settlement_source";

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ShippingRefundInference {
    Covered,
    Below,
    None,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct DeliveryChargeOutcome {
    pub state: CostState,
    pub retained: Option<Decimal>,
    pub inference: ShippingRefundInference,
    /// Set only for non-online collections.
    pub no_settlement_reason: bool,
}

pub fn infer_delivery_charge_retained(
    shipping_charge: Decimal,
    refund_amount: Decimal,
    collection_online: bool,
) -> DeliveryChargeOutcome {
    if !collection_online {
        return DeliveryChargeOutcome {
            state: CostState::Unavailable,
            retained: None,
            inference: ShippingRefundInference::None,
            no_settlement_reason: true,
        };
    }
    if refund_amount <= Decimal::ZERO {
        return DeliveryChargeOutcome {
            state: CostState::Actual,
            retained: Some(shipping_charge),
            inference: ShippingRefundInference::None,
            no_settlement_reason: false,
        };
    }
    if refund_amount >= shipping_charge {
        return DeliveryChargeOutcome {
            state: CostState::Actual,
            retained: Some(Decimal::ZERO),
            inference: ShippingRefundInference::Covered,
            no_settlement_reason: false,
        };
    }
    // NOTE — TS keeps the FULL charge here (`retained: shippingCharge`,
    // inference `'below'`): the refund did not cover the charge, so the
    // charge is retained and the shortfall is disclosed, not deducted.
    DeliveryChargeOutcome {
        state: CostState::Actual,
        retained: Some(shipping_charge),
        inference: ShippingRefundInference::Below,
        no_settlement_reason: false,
    }
}

// ---------------------------------------------------------------------------
// Single-count contribution bridge (D12, §2.11)
// ---------------------------------------------------------------------------

/// TBC = CP + DCR. CP + FM is forbidden (subtracts courier cost twice).
pub fn compute_contribution_profit(
    net_sales: Decimal,
    cogs: Decimal,
    courier_cost: Decimal,
    payment_fees: Decimal,
    marketing_cost: Decimal,
) -> Decimal {
    net_sales - cogs - courier_cost - payment_fees - marketing_cost
}

/// Diagnostic of the delivery axis only — never an additive bridge operand.
pub fn compute_fulfillment_margin(
    delivery_charge_retained: Decimal,
    courier_cost: Decimal,
) -> Decimal {
    delivery_charge_retained - courier_cost
}

pub fn compute_total_business_contribution(
    contribution_profit: Decimal,
    delivery_charge_retained: Decimal,
) -> Decimal {
    contribution_profit + delivery_charge_retained
}

pub fn compute_net_profit(
    total_business_contribution: Decimal,
    operating_expenses: Decimal,
) -> Decimal {
    total_business_contribution - operating_expenses
}

/// Operating Profit = TBC − OE. Numerically equal to Net Profit while Other
/// Costs is not_applicable — locked by test.
pub fn compute_operating_profit(
    total_business_contribution: Decimal,
    operating_expenses: Decimal,
) -> Decimal {
    total_business_contribution - operating_expenses
}

/// Component-once ledger (§2.11): every component in exactly one place.
/// Ten parameters by design: the ledger has ten components, and this
/// signature mirrors the TS `computeNetProfitFromLedger` input object
/// field-for-field so a port audit can check them one-to-one.
#[allow(clippy::too_many_arguments)]
pub fn compute_net_profit_from_ledger(
    gross_sales: Decimal,
    discounts: Decimal,
    returns: Decimal,
    refunds_reversal: Decimal,
    delivery_charge_retained: Decimal,
    cogs: Decimal,
    courier_cost: Decimal,
    payment_fees: Decimal,
    marketing_cost: Decimal,
    operating_expenses: Decimal,
) -> Decimal {
    gross_sales - discounts - returns - refunds_reversal + delivery_charge_retained
        - cogs
        - courier_cost
        - payment_fees
        - marketing_cost
        - operating_expenses
}

/// Margins (§2.5): Net Sales <= 0 (or missing) ⇒ None → renders "N/A".
pub fn compute_margin(profit: Decimal, net_sales: Option<Decimal>) -> Option<Decimal> {
    match net_sales {
        None => None,
        Some(ns) if !(ns > Decimal::ZERO) => None,
        Some(ns) => Some(profit / ns),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::time::parse_timestamp;
    use rust_decimal_macros::dec;

    fn dt(s: &str) -> DateTime<Utc> {
        parse_timestamp(s).unwrap()
    }

    fn entry(status: &str, ts: &str) -> TimelineEntry {
        TimelineEntry::from_raw(status, ts)
    }

    fn approx(a: Decimal, b: Decimal) -> bool {
        (a - b).abs() < dec!(0.00001)
    }

    #[test]
    fn lifecycle_vocabulary() {
        assert_eq!(ORDER_STATUSES.len(), 16);
        assert!(ORDER_STATUSES.contains(&"Delivered"));
        assert!(is_final_status("Delivered").unwrap());
        assert!(!(is_final_status("Pending").unwrap()));
        assert!(is_final_status("Cancelled").unwrap());
        assert!(!(is_final_status("Partial").unwrap()));
        assert!(is_final_status("Bogus").is_err());
        assert!(is_final_status("delivered").is_err());
        assert_eq!(
            recognition_group("Delivered").unwrap(),
            RecognitionGroup::Recognised
        );
        assert_eq!(
            recognition_group("Cancelled").unwrap(),
            RecognitionGroup::Never
        );
        assert_eq!(
            recognition_group("Return Pending").unwrap(),
            RecognitionGroup::Conditional
        );
    }

    #[test]
    fn conditional_recognition_matrix() {
        assert_eq!(
            resolve_conditional_recognition("Return Pending", true).unwrap(),
            ConditionalRecognition::Recognised
        );
        assert_eq!(
            resolve_conditional_recognition("Return Pending", false).unwrap(),
            ConditionalRecognition::Unrecognised
        );
        assert_eq!(
            resolve_conditional_recognition("Returned", true).unwrap(),
            ConditionalRecognition::Reversed
        );
        assert_eq!(
            resolve_conditional_recognition("Returned", false).unwrap(),
            ConditionalRecognition::Unrecognised
        );
        assert_eq!(
            resolve_conditional_recognition("Delivered", false).unwrap(),
            ConditionalRecognition::Recognised
        );
        assert_eq!(
            resolve_conditional_recognition("Pending", false).unwrap(),
            ConditionalRecognition::Unrecognised
        );
        assert!(is_revenue_recognised("Delivered", false).unwrap());
        assert!(is_revenue_recognised("Returned", true).unwrap());
        assert!(!(is_revenue_recognised("Returned", false).unwrap()));
        assert!(!(is_revenue_recognised("Pending", false).unwrap()));
    }

    #[test]
    fn delivered_transition_latest_wins_ties_to_later_entry() {
        let tl = vec![
            entry("Delivered", "2026-09-05T10:00:00+06:00"),
            entry("Delivered", "2026-09-10T10:00:00+06:00"),
            entry("Delivered", "2026-09-10T10:00:00+06:00"),
        ];
        // Tie on timestamp: the later array entry wins.
        assert_eq!(
            find_delivered_transition(&tl).unwrap().timestamp,
            Some(dt("2026-09-10T10:00:00+06:00"))
        );
        let tl2 = vec![
            entry("Delivered", "not-a-date"),
            entry("Shipping", "2026-09-10T10:00:00+06:00"),
        ];
        assert!(find_delivered_transition(&tl2).is_none());
    }

    #[test]
    fn revenue_event_timeline_dispatch_undated() {
        // Timeline wins.
        let ev = resolve_revenue_event(&RevenueEventInput {
            timeline: &[entry("Delivered", "2026-09-10T10:00:00+06:00")],
            dispatch_delivered_at: Some(dt("2026-09-11T10:00:00+06:00")),
            current_status: Some("Delivered"),
        });
        assert!(ev.recognised);
        assert_eq!(ev.revenue_date, Some(dt("2026-09-10T10:00:00+06:00")));
        assert_eq!(ev.revenue_date_source, Some(RevenueDateSource::Timeline));
        // Dispatch fallback.
        let ev = resolve_revenue_event(&RevenueEventInput {
            timeline: &[],
            dispatch_delivered_at: Some(dt("2026-09-12T10:00:00+06:00")),
            current_status: Some("Delivered"),
        });
        assert!(ev.recognised);
        assert_eq!(ev.revenue_date_source, Some(RevenueDateSource::Dispatch));
        // Unparseable Delivered + no dispatch: undated, never invented.
        let ev = resolve_revenue_event(&RevenueEventInput {
            timeline: &[entry("Delivered", "not-a-date")],
            dispatch_delivered_at: None,
            current_status: Some("Delivered"),
        });
        assert!(!(ev.recognised));
        assert_eq!(ev.revenue_date, None);
        assert!(ev.undated_delivery);
        // No delivery claim at all.
        let ev = resolve_revenue_event(&RevenueEventInput {
            timeline: &[entry("Confirmed", "2026-09-10T10:00:00+06:00")],
            dispatch_delivered_at: None,
            current_status: Some("Confirmed"),
        });
        assert_eq!(
            ev,
            RevenueEvent {
                recognised: false,
                revenue_date: None,
                revenue_date_source: None,
                undated_delivery: false,
            }
        );
    }

    #[test]
    fn return_resolution() {
        let delivered = Some(dt("2026-09-05T10:00:00+06:00"));
        // Delivered then returned: reversal.
        let r = resolve_return(
            &[
                entry("Delivered", "2026-09-05T10:00:00+06:00"),
                entry("Returned", "2026-09-20T10:00:00+06:00"),
            ],
            delivered,
        );
        assert!(r.has_return);
        assert_eq!(r.return_at, Some(dt("2026-09-20T10:00:00+06:00")));
        assert!(r.reverses_revenue);
        // Return before delivery: no reversal (F9).
        let r = resolve_return(
            &[
                entry("Shipping", "2026-09-05T10:00:00+06:00"),
                entry("Returned", "2026-09-20T10:00:00+06:00"),
            ],
            None,
        );
        assert!(!(r.reverses_revenue));
        // Unparseable return timestamp: claimed, never dated, never reversal.
        let r = resolve_return(&[entry("Returned", "not-a-date")], delivered);
        assert_eq!(
            r,
            ReturnResolution {
                has_return: true,
                return_at: None,
                reverses_revenue: false
            }
        );
        // No return at all.
        let r = resolve_return(
            &[entry("Delivered", "2026-09-05T10:00:00+06:00")],
            delivered,
        );
        assert!(!(r.has_return));
    }

    #[test]
    fn partial_transition_is_last_in_array_order_not_latest_timestamp() {
        // TS findPartialTransition scans backwards: the LAST Partial entry
        // in array order wins, even when an earlier entry is later-dated.
        let tl = vec![
            entry("Partial", "2026-10-05T00:00:00Z"),
            entry("Partial", "2026-10-03T00:00:00Z"),
        ];
        assert_eq!(
            find_partial_transition(&tl).unwrap().timestamp,
            Some(dt("2026-10-03T00:00:00Z"))
        );
        assert!(find_partial_transition(&[entry("Delivered", "2026-10-03T00:00:00Z")]).is_none());
        let r = resolve_partial_recognition("Partial", &tl);
        assert_eq!(
            r,
            PartialRecognition {
                recognised: true,
                partial_at: Some(dt("2026-10-03T00:00:00Z"))
            }
        );
        // Undated Partial transition: unrecognised (W5).
        let r = resolve_partial_recognition("Partial", &[entry("Partial", "not-a-date")]);
        assert_eq!(
            r,
            PartialRecognition {
                recognised: false,
                partial_at: None
            }
        );
        // Only about the Partial status.
        let r = resolve_partial_recognition("Delivered", &tl);
        assert!(!(r.recognised));
    }

    #[test]
    fn refund_crossover_d7() {
        assert_eq!(classify_refund(true, true), RefundTreatment::Informational);
        assert_eq!(classify_refund(true, false), RefundTreatment::Reversal);
        assert_eq!(classify_refund(false, true), RefundTreatment::NotAReversal);
        assert_eq!(classify_refund(false, false), RefundTreatment::NotAReversal);
        // Length-only contract.
        assert_eq!(classify_refunds(true, false, 3).len(), 3);
        assert!(classify_refunds(true, false, 3)
            .iter()
            .all(|t| *t == RefundTreatment::Reversal));
        assert!(has_double_reversal(true, RefundTreatment::Reversal));
        assert!(!(has_double_reversal(false, RefundTreatment::Reversal)));
        assert!(!(has_double_reversal(true, RefundTreatment::Informational)));
    }

    #[test]
    fn allocate_discount_proportional() {
        let out = allocate_discount(&[dec!(600), dec!(400)], dec!(100));
        assert_eq!(out[0].allocated, dec!(60));
        assert_eq!(out[1].allocated, dec!(40));
        assert_eq!(out[0].net, dec!(540));
        assert_eq!(out[1].net, dec!(360));
    }

    #[test]
    fn allocate_discount_foots_exactly() {
        let out = allocate_discount(&[dec!(100), dec!(200), dec!(300)], dec!(60));
        let allocated: Decimal = out.iter().map(|l| l.allocated).sum();
        let net: Decimal = out.iter().map(|l| l.net).sum();
        assert_eq!(allocated, dec!(60));
        assert_eq!(net, dec!(540));
    }

    #[test]
    fn allocate_discount_overflow_allocates_full_gross() {
        let out = allocate_discount(&[dec!(50), dec!(50)], dec!(200));
        assert_eq!(
            out.iter().map(|l| l.allocated).collect::<Vec<_>>(),
            vec![dec!(50), dec!(50)]
        );
        assert!(out.iter().all(|l| l.net == dec!(0)));
    }

    #[test]
    fn allocate_discount_third_cent_leftover_largest_remainder() {
        // TS fixture: [1,1,1] @ 1 → [0.34, 0.33, 0.33]. Ties on the
        // fractional remainder keep line order (stable sort); the single
        // leftover cent goes to the first line.
        let out = allocate_discount(&[dec!(1), dec!(1), dec!(1)], dec!(1));
        assert_eq!(
            out.iter().map(|l| l.allocated).collect::<Vec<_>>(),
            vec![dec!(0.34), dec!(0.33), dec!(0.33)]
        );
        assert_eq!(out.iter().map(|l| l.allocated).sum::<Decimal>(), dec!(1));
        assert_eq!(out.iter().map(|l| l.net).sum::<Decimal>(), dec!(2));
    }

    #[test]
    fn allocate_discount_negative_grosses_count_as_zero() {
        let out = allocate_discount(&[dec!(100), dec!(-50), dec!(0)], dec!(30));
        assert_eq!(
            out.iter().map(|l| l.allocated).collect::<Vec<_>>(),
            vec![dec!(30), dec!(0), dec!(0)]
        );
    }

    #[test]
    fn allocate_discount_zero_cases() {
        let out = allocate_discount(&[dec!(0), dec!(0)], dec!(50));
        assert!(out
            .iter()
            .all(|l| l.allocated == dec!(0) && l.net == dec!(0)));
        // Zero discount: allocated 0, net is the rounded gross.
        let out = allocate_discount(&[dec!(100), dec!(200)], dec!(0));
        assert_eq!(
            out[0],
            AllocatedLine {
                allocated: dec!(0),
                net: dec!(100)
            }
        );
        // Discount equal to gross: full allocation.
        let out = allocate_discount(&[dec!(100), dec!(200)], dec!(300));
        assert!(out.iter().all(|l| l.net == dec!(0)));
        // Empty input.
        assert!(allocate_discount(&[], dec!(100)).is_empty());
    }

    #[test]
    fn cost_states() {
        assert_eq!(
            cogs_line_state(Some(dec!(10)), Some(CogsCostType::Actual)),
            CostState::Actual
        );
        assert_eq!(
            cogs_line_state(Some(dec!(10)), Some(CogsCostType::Estimated)),
            CostState::Estimated
        );
        assert_eq!(
            cogs_line_state(None, Some(CogsCostType::Actual)),
            CostState::Unavailable
        );
        assert_eq!(
            cogs_line_state(Some(dec!(10)), None),
            CostState::Unavailable
        );
        assert_eq!(
            fulfillment_cost_state(Some(dec!(60)), Some(FulfillmentCostSource::Manual)),
            CostState::Actual
        );
        assert_eq!(
            fulfillment_cost_state(Some(dec!(60)), Some(FulfillmentCostSource::CourierInvoice)),
            CostState::Actual
        );
        assert_eq!(
            fulfillment_cost_state(Some(dec!(60)), Some(FulfillmentCostSource::CourierDefault)),
            CostState::Estimated
        );
        assert_eq!(
            fulfillment_cost_state(None, Some(FulfillmentCostSource::Manual)),
            CostState::Unavailable
        );
        assert_eq!(
            fulfillment_cost_state(Some(dec!(60)), None),
            CostState::Unavailable
        );
        assert_eq!(payment_fee_state(Some(dec!(5))), CostState::Actual);
        assert_eq!(payment_fee_state(None), CostState::Unavailable);
        assert_eq!(OTHER_COSTS_STATE, CostState::NotApplicable);
    }

    #[test]
    fn marketing_spend_date_strictness() {
        let rows = vec![
            MarketingConsumptionRow {
                calculated_cost: dec!(100),
                spend_date: Some(dt("2026-08-05T00:00:00Z")),
            },
            MarketingConsumptionRow {
                calculated_cost: dec!(50),
                spend_date: Some(dt("2026-07-01T00:00:00Z")),
            },
            MarketingConsumptionRow {
                calculated_cost: dec!(30),
                spend_date: None,
            },
        ];
        let cost = marketing_period_cost(
            &rows,
            dt("2026-08-01T00:00:00Z"),
            dt("2026-08-31T00:00:00Z"),
        )
        .unwrap();
        assert_eq!(cost.total, dec!(100));
        assert_eq!(cost.state, CostState::Unavailable);
        assert_eq!(cost.dated_rows, 1);
        assert_eq!(cost.undated_rows, 1);
        assert_eq!(cost.undated_amount, dec!(30));
        assert!(cost.has_estimated_reference);
        // R17 identity.
        let id = marketing_identity_totals(&rows);
        assert_eq!(id.all_time_cost, dec!(180));
        assert_eq!(id.dated_cost, dec!(150));
        assert_eq!(id.undated_cost, dec!(30));
        // Inverted range errors (TS throws).
        assert!(marketing_period_cost(
            &rows,
            dt("2026-08-31T00:00:00Z"),
            dt("2026-08-01T00:00:00Z")
        )
        .is_err());
    }

    #[test]
    fn doi_and_movement() {
        assert_eq!(
            compute_doi(dec!(0), dec!(100), None).unwrap(),
            DaysOfInventory::Infinite
        );
        assert!(approx(
            match compute_doi(dec!(10), dec!(300), None).unwrap() {
                DaysOfInventory::Finite(d) => d,
                DaysOfInventory::Infinite => panic!("expected finite"),
            },
            dec!(900)
        ));
        assert!(compute_doi(dec!(-1), dec!(10), None).is_err());
        assert_eq!(
            classify_movement(dec!(0), dec!(10), None, None).unwrap(),
            MovementClass::Dead
        );
        assert_eq!(
            classify_movement(dec!(10), dec!(100), None, None).unwrap(),
            MovementClass::Slow
        );
        assert_eq!(
            classify_movement(dec!(100), dec!(10), None, None).unwrap(),
            MovementClass::Fast
        );
        assert_eq!(
            classify_movement(dec!(10), dec!(20), None, None).unwrap(),
            MovementClass::Normal
        );
        assert_eq!(MOVEMENT_FAST_DOI_MAX, 30);
        assert_eq!(MOVEMENT_SLOW_DOI_MIN, 90);
    }

    #[test]
    fn delivery_charge_inference() {
        // No refund: full charge retained, no inference.
        let o = infer_delivery_charge_retained(dec!(80), dec!(0), true);
        assert_eq!(o.retained, Some(dec!(80)));
        assert_eq!(o.inference, ShippingRefundInference::None);
        // Refund covers the charge: retained 0, covered.
        let o = infer_delivery_charge_retained(dec!(80), dec!(100), true);
        assert_eq!(o.retained, Some(dec!(0)));
        assert_eq!(o.inference, ShippingRefundInference::Covered);
        // Refund below the charge: full charge retained, disclosed below.
        let o = infer_delivery_charge_retained(dec!(80), dec!(30), true);
        assert_eq!(o.retained, Some(dec!(80)));
        assert_eq!(o.inference, ShippingRefundInference::Below);
        // Non-online: unavailable, never inferred.
        let o = infer_delivery_charge_retained(dec!(80), dec!(0), false);
        assert_eq!(o.state, CostState::Unavailable);
        assert_eq!(o.retained, None);
        assert!(o.no_settlement_reason);
    }

    #[test]
    fn bridge_and_margins() {
        assert_eq!(
            compute_contribution_profit(dec!(1000), dec!(120), dec!(60), dec!(20), dec!(100)),
            dec!(700)
        );
        assert_eq!(compute_fulfillment_margin(dec!(80), dec!(60)), dec!(20));
        assert_eq!(
            compute_total_business_contribution(dec!(700), dec!(80)),
            dec!(780)
        );
        assert_eq!(compute_net_profit(dec!(780), dec!(50)), dec!(730));
        assert_eq!(compute_operating_profit(dec!(780), dec!(50)), dec!(730));
        assert_eq!(
            compute_net_profit_from_ledger(
                dec!(1000),
                dec!(100),
                dec!(0),
                dec!(0),
                dec!(80),
                dec!(120),
                dec!(60),
                dec!(20),
                dec!(100),
                dec!(50)
            ),
            dec!(630)
        );
        assert_eq!(compute_margin(dec!(100), Some(dec!(1000))), Some(dec!(0.1)));
        assert_eq!(compute_margin(dec!(100), Some(dec!(0))), None);
        assert_eq!(compute_margin(dec!(100), Some(dec!(-5))), None);
        assert_eq!(compute_margin(dec!(100), None), None);
    }
}
