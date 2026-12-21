//! POS rules: exact-poisha sale totals, payment reconciliation
//! (Node: POS orders always PAID, payments must sum EXACTLY to
//! total; no payments = single CASH for full total), session
//! close reconciliation (PAID total population).

use rust_decimal::{Decimal, RoundingStrategy};

use super::errors::PosError;
use super::model::{PosPayment, SaleLine, SaleTotals, SessionState};

fn round2(v: Decimal) -> Decimal {
    v.round_dp_with_strategy(2, RoundingStrategy::MidpointAwayFromZero)
}

/// Compute sale totals. Per-line gross rounded HALF_UP 2dp
/// once; order discount clamped so total never negative.
pub fn sale_totals(lines: &[SaleLine], order_discount: Decimal) -> Result<SaleTotals, PosError> {
    if lines.is_empty() {
        return Err(PosError::Sale(
            "POS order must have at least one item".into(),
        ));
    }
    let mut subtotal = Decimal::ZERO;
    let mut discount_total = Decimal::ZERO;
    for line in lines {
        if line.quantity <= 0 {
            return Err(PosError::Sale("Quantity must be positive".into()));
        }
        if line.unit_price < Decimal::ZERO || line.discount < Decimal::ZERO {
            return Err(PosError::Sale(
                "Price and discount cannot be negative".into(),
            ));
        }
        let gross = round2(line.unit_price * Decimal::from(line.quantity));
        if line.discount > gross {
            return Err(PosError::Sale("Line discount exceeds line total".into()));
        }
        subtotal += gross;
        discount_total += round2(line.discount);
    }
    if order_discount < Decimal::ZERO {
        return Err(PosError::Sale("Discount cannot be negative".into()));
    }
    discount_total += round2(order_discount);
    let total = (subtotal - discount_total).max(Decimal::ZERO);
    // discount_total reported capped at subtotal (total floor 0)
    let discount_total = discount_total.min(subtotal);
    Ok(SaleTotals {
        subtotal,
        discount_total,
        total,
    })
}

/// Validate payments sum EXACTLY to total (Node
/// validatePaymentsExact). Empty payments = implicit single
/// CASH leg for the full total (caller creates it).
pub fn validate_payments_exact(
    payments: &[PosPayment],
    total: Decimal,
) -> Result<Vec<PosPayment>, PosError> {
    if payments.is_empty() {
        return Ok(vec![PosPayment {
            method: "CASH".into(),
            amount: total,
        }]);
    }
    let paid: Decimal = payments.iter().map(|p| round2(p.amount)).sum();
    if payments.iter().any(|p| p.amount <= Decimal::ZERO) {
        return Err(PosError::Sale("Payment amount must be positive".into()));
    }
    if paid != total {
        return Err(PosError::PaymentMismatch {
            total: total.normalize().to_string(),
            paid: paid.normalize().to_string(),
        });
    }
    Ok(payments.to_vec())
}

/// Change due for cash tendered over total (display only;
/// recorded payments stay exact).
pub fn change_due(tendered: Decimal, total: Decimal) -> Decimal {
    (round2(tendered) - total).max(Decimal::ZERO)
}

/// Session close: only open -> closed; expected cash =
/// opening float + PAID cash total; variance exact.
pub fn close_session(
    state: SessionState,
    opening_float: Decimal,
    paid_cash_total: Decimal,
    counted_cash: Decimal,
) -> Result<Decimal, PosError> {
    if state != SessionState::Open {
        return Err(PosError::Session("POS session is already closed".into()));
    }
    let expected = round2(opening_float) + round2(paid_cash_total);
    Ok(round2(counted_cash) - expected)
}

/// Stock validation: every line quantity <= available.
pub fn validate_stock(lines: &[(String, i64, i64)]) -> Result<(), PosError> {
    for (item_id, qty, available) in lines {
        if qty > available {
            return Err(PosError::Sale(format!(
                "Insufficient stock for {item_id}: requested {qty}, available {available}"
            )));
        }
    }
    Ok(())
}
