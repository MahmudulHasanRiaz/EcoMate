//! Pure settlement rules: commission math, expected COD, COD
//! position, matcher, reconciliation subset, customer credit.
//! Node order of operations preserved; money exact poisha,
//! rounding once HALF_UP (MidpointAwayFromZero = Node ROUND_HALF_UP
//! for the non-negative money here; negative residual uses
//! away-from-zero, pinned in tests vs Node Math.round divergence).

use std::collections::{HashMap, HashSet};

use rust_decimal::{Decimal, RoundingStrategy};

use super::errors::SettlementError;
use super::model::*;

/// MONEY_EPSILON 0.01 taka = 1 poisha.
pub const MONEY_EPSILON_POISHA: i128 = 1;
/// RESIDUAL_TOLERANCE 0.05 taka = 5 poisha.
pub const RESIDUAL_TOLERANCE_POISHA: i128 = 5;
/// Default residual threshold 100 taka.
pub const DEFAULT_RESIDUAL_THRESHOLD_POISHA: i128 = 10_000;
/// Default arithmetic tolerance 1 taka.
pub const DEFAULT_ARITHMETIC_TOLERANCE_POISHA: i128 = 100;

/// Decimal taka -> poisha, HALF_UP once.
pub fn to_poisha(v: Decimal) -> i128 {
    let r = v.round_dp_with_strategy(2, RoundingStrategy::MidpointAwayFromZero);
    // scale 2 => mantissa is poisha
    r.mantissa() * 10i128.pow(2 - r.scale())
}

/// calculateCommissionMoney: basis -> min gate -> fixed|percent
/// (exact mul, /100) -> cap -> round once -> <=0 null.
pub fn calculate_commission(
    rule: &CommissionRule,
    total: Decimal,
    subtotal: Decimal,
) -> Option<CommissionResult> {
    let source = match rule.value_basis {
        ValueBasis::Subtotal => subtotal,
        ValueBasis::OrderTotal => total,
    };
    if let Some(min) = rule.min_order_amount
        && source < min
    {
        return None;
    }
    let mut amount = match rule.amount_type {
        AmountType::Fixed => rule.amount,
        AmountType::Percentage => source * rule.amount / Decimal::from(100),
    };
    let mut cap_applied = false;
    if let Some(cap) = rule.cap_per_order
        && amount > cap
    {
        amount = cap;
        cap_applied = true;
    }
    let amount_poisha = to_poisha(amount);
    if amount_poisha <= 0 {
        return None;
    }
    Some(CommissionResult {
        amount_poisha,
        source_poisha: to_poisha(source),
        cap_applied,
    })
}

/// thresholdQualifies: countAfter > minimum (51st earns at min 50).
pub fn threshold_qualifies(minimum_count: i64, count_before: i64) -> (bool, i64) {
    let after = count_before + 1;
    (after > minimum_count, after)
}

/// periodKeyFor: Dhaka (UTC+6) calendar bucket. `unix_seconds` UTC.
pub fn period_key(period: ThresholdPeriod, unix_seconds: i64) -> String {
    let shifted = unix_seconds + 6 * 3600;
    let days = shifted.div_euclid(86_400);
    let (y, m, d) = civil_from_days(days);
    match period {
        ThresholdPeriod::Daily => format!("{y:04}-{m:02}-{d:02}"),
        ThresholdPeriod::Monthly => format!("{y:04}-{m:02}"),
        ThresholdPeriod::Yearly => format!("{y:04}"),
        ThresholdPeriod::Weekly => {
            // ISO week: Thursday of this week decides year.
            let dow_mon0 = (days + 3).rem_euclid(7); // 1970-01-01 Thu; Mon=0
            let thursday = days - dow_mon0 + 3;
            let (iso_year, _, _) = civil_from_days(thursday);
            let jan4 = days_from_civil(iso_year, 1, 4);
            let jan4_dow = (jan4 + 3).rem_euclid(7);
            let first_thursday = jan4 - jan4_dow + 3;
            let week = (thursday - first_thursday) / 7 + 1;
            format!("{iso_year:04}-W{week:02}")
        }
    }
}

fn civil_from_days(z: i64) -> (i64, u32, u32) {
    // Howard Hinnant civil_from_days, epoch 1970-01-01.
    let z = z + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z.rem_euclid(146_097);
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let y = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = (doy - (153 * mp + 2) / 5 + 1) as u32;
    let m = if mp < 10 { mp + 3 } else { mp - 9 } as u32;
    (if m <= 2 { y + 1 } else { y }, m, d)
}

fn days_from_civil(y: i64, m: u32, d: u32) -> i64 {
    let y = if m <= 2 { y - 1 } else { y };
    let era = y.div_euclid(400);
    let yoe = y.rem_euclid(400);
    let mp = if m > 2 { m - 3 } else { m + 9 } as i64;
    let doy = (153 * mp + 2) / 5 + d as i64 - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146_097 + doe - 719_468
}

/// approval_pending / exceptional never settles (owner-locked).
pub fn is_unsettled_courier_status(status: Option<&str>) -> bool {
    let s = status.unwrap_or("").trim().to_lowercase();
    if s.is_empty() {
        return false;
    }
    s == "exceptional" || s.ends_with("_approval_pending")
}

/// deriveOrderDue: total - PAID (excl courier_settlement) - credit
/// - returns, floor 0; row-less PAID => 0; cancelled => 0.
pub fn derived_due_poisha(
    total_poisha: i128,
    payments: &[PaymentFact],
    received_return_poisha: i128,
    cancelled: bool,
    payment_status: Option<&str>,
) -> i128 {
    let mut paid = 0i128;
    let mut credit = 0i128;
    let mut has_paid_row = false;
    for p in payments {
        if p.status != "PAID" || p.gateway_code == "courier_settlement" {
            continue;
        }
        has_paid_row = true;
        paid += p.amount_poisha;
        credit += p.applied_credit_poisha;
    }
    if cancelled || (payment_status == Some("PAID") && !has_paid_row) {
        return 0;
    }
    (total_poisha - paid - credit - received_return_poisha).max(0)
}

/// expectedCod (economics.ts §2.1).
pub fn expected_cod(order: &ExpectedCodOrder) -> ExpectedCod {
    let zero = ExpectedCod {
        value_poisha: 0,
        source: ExpectedCodSource::NotCod,
    };
    if order.payment_option_type.as_deref() != Some("CASH_ON_DELIVERY")
        || order.trashed
        || order.status_name.as_deref() == Some("Cancelled")
        || is_unsettled_courier_status(order.courier_status.as_deref())
    {
        return zero;
    }
    if order.payments.is_empty() {
        if order.payment_status.as_deref() == Some("PAID") {
            return ExpectedCod {
                value_poisha: 0,
                source: ExpectedCodSource::CashPayments,
            };
        }
        return ExpectedCod {
            value_poisha: order.total_poisha,
            source: ExpectedCodSource::OrderTotalFallback,
        };
    }
    ExpectedCod {
        value_poisha: derived_due_poisha(
            order.total_poisha,
            &order.payments,
            0,
            false,
            order.payment_status.as_deref(),
        ),
        source: ExpectedCodSource::CashPayments,
    }
}

/// residual = collected - charges - net.
pub fn residual_poisha(collected: i128, charges: i128, net: i128) -> i128 {
    collected - charges - net
}

/// codPosition = expected - charges - netCashMovement (>0 courier owes us).
pub fn cod_position_poisha(expected: i128, charges: i128, net_cash: i128) -> i128 {
    expected - charges - net_cash
}

/// Actionable balances / shortfalls (§3), all floored at 0.
pub fn outstanding_cod(position: i128) -> i128 {
    position.max(0)
}
/// Balance we owe courier.
pub fn payable_to_courier(position: i128) -> i128 {
    (-position).max(0)
}
/// Expected not collected.
pub fn collection_shortfall(expected: i128, gross_collected: i128) -> i128 {
    (expected - gross_collected).max(0)
}
/// Collected not remitted.
pub fn remittance_shortfall(gross: i128, charges: i128, net_cash: i128) -> i128 {
    (gross - charges - net_cash).max(0)
}
/// Cash received leg.
pub fn cash_received(net: i128) -> i128 {
    net.max(0)
}
/// Cash disbursed leg.
pub fn cash_disbursed(net: i128) -> i128 {
    (-net).max(0)
}

/// residualSeverity: none <=0.05, red > threshold, else yellow.
pub fn residual_severity(residual: i128, threshold: i128) -> Option<Severity> {
    let abs = residual.abs();
    if abs <= RESIDUAL_TOLERANCE_POISHA {
        None
    } else if abs > threshold {
        Some(Severity::Red)
    } else {
        Some(Severity::Yellow)
    }
}

/// Identifier normalisation: trim, cut 100 chars, lowercase.
pub fn norm_identifier(value: &str) -> String {
    value
        .trim()
        .chars()
        .take(100)
        .collect::<String>()
        .to_lowercase()
}

/// Match indexes (pre-built maps, keys already norm_identifier'd).
#[derive(Debug, Default)]
pub struct MatchIndexes {
    /// Dispatch by consignment.
    pub dispatch_by_consignment: HashMap<String, DispatchRef>,
    /// Dispatch by tracking.
    pub dispatch_by_tracking: HashMap<String, DispatchRef>,
    /// Order id by display id.
    pub order_by_display_id: HashMap<String, String>,
    /// Order id by external id.
    pub order_by_external_id: HashMap<String, String>,
    /// Order id by consignment.
    pub order_by_consignment: HashMap<String, String>,
    /// Order id by tracking.
    pub order_by_tracking: HashMap<String, String>,
}

/// matchRow: descriptor precedence, dispatch before order fallback.
pub fn match_row(
    row: &MatchIdentifier,
    identifier_order: &[IdentifierField],
    ix: &MatchIndexes,
) -> MatchResult {
    let default_order = [
        IdentifierField::ConsignmentId,
        IdentifierField::DisplayId,
        IdentifierField::TrackingCode,
    ];
    let order: &[IdentifierField] = if identifier_order.is_empty() {
        &default_order
    } else {
        identifier_order
    };
    let none = MatchResult {
        order_id: None,
        dispatch_id: None,
        credential_set_id: None,
        method: MatchMethod::None,
        via: None,
    };
    for field in order {
        match field {
            IdentifierField::ConsignmentId => {
                if let Some(v) = row.consignment_id.as_deref().filter(|s| !s.is_empty()) {
                    let key = norm_identifier(v);
                    if let Some(d) = ix.dispatch_by_consignment.get(&key) {
                        return MatchResult {
                            order_id: d.order_id.clone(),
                            dispatch_id: Some(d.id.clone()),
                            credential_set_id: d.credential_set_id.clone(),
                            method: MatchMethod::ByConsignment,
                            via: Some("dispatch"),
                        };
                    }
                    if let Some(o) = ix.order_by_consignment.get(&key) {
                        return MatchResult {
                            order_id: Some(o.clone()),
                            dispatch_id: None,
                            credential_set_id: None,
                            method: MatchMethod::ByConsignment,
                            via: Some("order"),
                        };
                    }
                }
            }
            IdentifierField::DisplayId | IdentifierField::OrderId => {
                if let Some(v) = row.display_id.as_deref().filter(|s| !s.is_empty()) {
                    let key = norm_identifier(v);
                    if let Some(o) = ix.order_by_display_id.get(&key) {
                        return MatchResult {
                            order_id: Some(o.clone()),
                            dispatch_id: None,
                            credential_set_id: None,
                            method: MatchMethod::ByOrderDisplayId,
                            via: Some("displayId"),
                        };
                    }
                    if let Some(o) = ix.order_by_external_id.get(&key) {
                        return MatchResult {
                            order_id: Some(o.clone()),
                            dispatch_id: None,
                            credential_set_id: None,
                            method: MatchMethod::ByOrderExternalId,
                            via: Some("displayId→externalOrderId"),
                        };
                    }
                }
            }
            IdentifierField::TrackingCode => {
                if let Some(v) = row.tracking_code.as_deref().filter(|s| !s.is_empty()) {
                    let key = norm_identifier(v);
                    if let Some(d) = ix.dispatch_by_tracking.get(&key) {
                        return MatchResult {
                            order_id: d.order_id.clone(),
                            dispatch_id: Some(d.id.clone()),
                            credential_set_id: d.credential_set_id.clone(),
                            method: MatchMethod::ByTracking,
                            via: Some("dispatch"),
                        };
                    }
                    if let Some(o) = ix.order_by_tracking.get(&key) {
                        return MatchResult {
                            order_id: Some(o.clone()),
                            dispatch_id: None,
                            credential_set_id: None,
                            method: MatchMethod::ByTracking,
                            via: Some("order"),
                        };
                    }
                }
            }
        }
    }
    none
}

/// Invoice account only when all tagged rows agree on one set.
pub fn derive_invoice_credential_set_id(matches: &[MatchResult]) -> Option<String> {
    let ids: HashSet<&str> = matches
        .iter()
        .filter_map(|m| m.credential_set_id.as_deref())
        .collect();
    if ids.len() == 1 {
        ids.into_iter().next().map(str::to_string)
    } else {
        None
    }
}

/// Reconciliation rule subset ported this lane (row/order scope,
/// money rules). Full 29-rule table remains — see coverage doc.
pub fn evaluate_rules(ctx: &RuleContext) -> Vec<Finding> {
    let mut out = Vec::new();
    let mut push = |id, severity, blocking| {
        out.push(Finding {
            id,
            severity,
            blocking,
        })
    };
    if ctx.row_class.as_deref() == Some("DATA") && ctx.has_identifier == Some(false) {
        push("MISSING_IDENTIFIER", Severity::Red, true);
    }
    if ctx.row_class.as_deref() == Some("DATA") && ctx.matched == Some(false) {
        push("NO_MATCH", Severity::Red, true);
    }
    if ctx.duplicate_settlement {
        push("DUPLICATE_SETTLEMENT", Severity::Red, true);
    }
    if let Some(pos) = ctx.cod_position_poisha
        && pos < -MONEY_EPSILON_POISHA
    {
        push("OVER_SETTLEMENT", Severity::Red, true);
    }
    if let (Some(gross), Some(expected)) = (ctx.gross_collected_poisha, ctx.expected_cod_poisha)
        && gross > expected + MONEY_EPSILON_POISHA
    {
        push("OVER_COLLECTION", Severity::Red, true);
    }
    let tol = ctx
        .arithmetic_tolerance_poisha
        .unwrap_or(DEFAULT_ARITHMETIC_TOLERANCE_POISHA);
    if let Some(delta) = ctx.arithmetic_delta_poisha {
        if delta.abs() > tol {
            push("ARITHMETIC_MISMATCH_HARD", Severity::Red, true);
        } else if delta.abs() > 0 {
            push("ARITHMETIC_MISMATCH_SOFT", Severity::Yellow, false);
        }
    }
    let threshold = ctx
        .residual_threshold_poisha
        .unwrap_or(DEFAULT_RESIDUAL_THRESHOLD_POISHA);
    if let Some(residual) = ctx.residual_poisha {
        if residual.abs() > threshold {
            push("RESIDUAL_LARGE", Severity::Red, true);
        } else if residual.abs() > RESIDUAL_TOLERANCE_POISHA {
            // Node RESIDUAL_UNEXPLAINED condition unverified beyond
            // severity table; tolerance gate from economics.ts.
            push("RESIDUAL_UNEXPLAINED", Severity::Yellow, false);
        }
    }
    if ctx.expected_cod_divergence {
        push("EXPECTED_COD_DIVERGENCE", Severity::Yellow, false);
    }
    out
}

/// isBlocked: red always; yellow when requireWarningAck + unacked.
pub fn is_blocked(findings: &[Finding], acknowledged: &HashSet<&str>, require_ack: bool) -> bool {
    findings.iter().any(|f| match f.severity {
        Severity::Red => true,
        Severity::Yellow => require_ack && !acknowledged.contains(f.id),
    })
}

/// Finance-rule approval validation (netRule + courier allowlists).
pub fn validate_finance_rule(net_rule: &str, courier: &str) -> Result<NetRule, SettlementError> {
    let rule = NetRule::parse(net_rule).ok_or(SettlementError::InvalidNetRule)?;
    if !SUPPORTED_COURIERS.contains(&courier) {
        return Err(SettlementError::UnknownCourier(
            courier.to_string(),
            SUPPORTED_COURIERS.join(", "),
        ));
    }
    Ok(rule)
}

/// Marginal overpay grant (customer credit): excessAfter -
/// excessBefore clamped >= 0; only PAID, positive new amount.
pub fn marginal_overpay_grant_poisha(
    order_total: i128,
    paid_before: i128,
    new_amount: i128,
    is_paid: bool,
) -> i128 {
    if !is_paid || new_amount <= 0 {
        return 0;
    }
    let before = (paid_before - order_total).max(0);
    let after = (paid_before + new_amount - order_total).max(0);
    (after - before).max(0)
}

/// Apply-credit validation + clamp to balance (never negative).
/// Requested must be positive, <=2dp (poisha-exact input here).
pub fn apply_credit_poisha(
    requested_poisha: i128,
    balance_poisha: i128,
) -> Result<i128, SettlementError> {
    if requested_poisha <= 0 {
        return Err(SettlementError::InvalidCreditAmount);
    }
    Ok(requested_poisha.min(balance_poisha.max(0)))
}

/// Parse taka string to poisha rejecting >2dp / non-positive
/// (Node applyCredit guard, exact instead of float epsilon).
pub fn parse_credit_amount(raw: &str) -> Result<i128, SettlementError> {
    let v: Decimal = raw
        .trim()
        .parse()
        .map_err(|_| SettlementError::InvalidCreditAmount)?;
    if v <= Decimal::ZERO || v.scale() > 2 {
        return Err(SettlementError::InvalidCreditAmount);
    }
    Ok(to_poisha(v))
}
