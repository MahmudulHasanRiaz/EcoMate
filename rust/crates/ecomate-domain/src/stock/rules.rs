//! Stock rules: reserve/release/deduct, ledger, adjust guards.

use super::errors::StockError;
use super::model::StockPosition;

/// Reserve `qty` against available stock. Never inflates reserved past
/// on-hand (Node oversell guard).
pub fn reserve(pos: StockPosition, qty: i64) -> Result<StockPosition, StockError> {
    if qty <= 0 {
        return Err(StockError::NonPositiveQuantity);
    }
    let available = pos.available();
    if qty > available {
        return Err(StockError::InsufficientAvailable {
            available,
            requested: qty,
        });
    }
    Ok(StockPosition {
        on_hand: pos.on_hand,
        reserved: pos.reserved + qty,
    })
}

/// Release a reservation back to available.
pub fn release(pos: StockPosition, qty: i64) -> Result<StockPosition, StockError> {
    if qty <= 0 {
        return Err(StockError::NonPositiveQuantity);
    }
    if qty > pos.reserved {
        return Err(StockError::ExceedsReserved {
            reserved: pos.reserved,
            requested: qty,
        });
    }
    Ok(StockPosition {
        on_hand: pos.on_hand,
        reserved: pos.reserved - qty,
    })
}

/// Deduct stock. `consumes_reservation` = dispatched order leg: both
/// on-hand and reserved drop. Otherwise (scrap/damage from available)
/// reserved is untouched and deduction may not eat into reserved.
pub fn deduct(
    pos: StockPosition,
    qty: i64,
    consumes_reservation: bool,
) -> Result<StockPosition, StockError> {
    if qty <= 0 {
        return Err(StockError::NonPositiveQuantity);
    }
    if consumes_reservation {
        if qty > pos.reserved {
            return Err(StockError::ExceedsReserved {
                reserved: pos.reserved,
                requested: qty,
            });
        }
        if qty > pos.on_hand {
            return Err(StockError::InsufficientOnHand {
                on_hand: pos.on_hand,
                requested: qty,
            });
        }
        Ok(StockPosition {
            on_hand: pos.on_hand - qty,
            reserved: pos.reserved - qty,
        })
    } else {
        let available = pos.available();
        if qty > available {
            return Err(StockError::InsufficientAvailable {
                available,
                requested: qty,
            });
        }
        Ok(StockPosition {
            on_hand: pos.on_hand - qty,
            reserved: pos.reserved,
        })
    }
}

/// One ledger leg. Ledger rows are written only for legs that actually
/// moved; a reservation-consuming deduction folds into ONE leg whose
/// quantity is the movement, not 2x (Node snapshot folding).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct LedgerLeg {
    pub moved: i64,
    pub stock_before: i64,
    pub stock_after: i64,
    pub reserved_before: i64,
    pub reserved_after: i64,
}

pub fn ledger_leg(before: StockPosition, after: StockPosition) -> LedgerLeg {
    LedgerLeg {
        moved: after.on_hand - before.on_hand,
        stock_before: before.on_hand,
        stock_after: after.on_hand,
        reserved_before: before.reserved,
        reserved_after: after.reserved,
    }
}

/// Ledger balance check: sum of leg movements must equal final on-hand
/// minus opening on-hand. Used by reconciliation parity probes.
pub fn ledger_balances(opening_on_hand: i64, legs: &[LedgerLeg], closing_on_hand: i64) -> bool {
    let moved: i64 = legs.iter().map(|l| l.moved).sum();
    opening_on_hand + moved == closing_on_hand
}

/// Physical adjust validation (Node physical-inventory controller):
/// positive adjust requires unitCost > 0; a negative adjust removing
/// at least 90% of available (or anything when available <= 0) is destructive
/// and needs explicit confirmation.
pub fn validate_physical_adjust(
    pos: StockPosition,
    quantity_delta: i64,
    unit_cost_poisha: Option<i128>,
    confirm_destructive: bool,
) -> Result<(), StockError> {
    if quantity_delta > 0 && unit_cost_poisha.is_none_or(|c| c <= 0) {
        return Err(StockError::UnitCostRequired);
    }
    if quantity_delta < 0 && !confirm_destructive {
        let available = pos.available();
        let removing = -quantity_delta;
        // removing >= 0.9 * available, integer-exact; available<=0 is
        // destructive by definition.
        if available <= 0 || removing * 10 >= available * 9 {
            return Err(StockError::DestructiveAdjustNeedsConfirm);
        }
    }
    Ok(())
}

/// Low-stock predicate (replenishment/low-stock reads).
pub fn is_low_stock(pos: StockPosition, threshold: i64) -> bool {
    pos.available() <= threshold
}
