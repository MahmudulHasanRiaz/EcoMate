#![allow(clippy::unwrap_used)]
//! Fixture tests beside the logic.

use super::{errors::*, model::*, rules::*};

fn pos(on_hand: i64, reserved: i64) -> StockPosition {
    StockPosition { on_hand, reserved }
}

#[test]
fn reserve_against_available_only() {
    assert_eq!(reserve(pos(10, 3), 7).unwrap(), pos(10, 10));
    assert_eq!(
        reserve(pos(10, 3), 8),
        Err(StockError::InsufficientAvailable {
            available: 7,
            requested: 8
        })
    );
    assert_eq!(reserve(pos(10, 0), 0), Err(StockError::NonPositiveQuantity));
}

#[test]
fn release_and_consume_reservation() {
    assert_eq!(release(pos(10, 4), 4).unwrap(), pos(10, 0));
    assert!(release(pos(10, 4), 5).is_err());
    // Dispatch leg: both drop, one ledger leg moved = -4 not -8.
    let after = deduct(pos(10, 4), 4, true).unwrap();
    assert_eq!(after, pos(6, 0));
    assert_eq!(ledger_leg(pos(10, 4), after).moved, -4);
}

#[test]
fn scrap_cannot_eat_reserved() {
    assert_eq!(deduct(pos(10, 8), 2, false).unwrap(), pos(8, 8));
    assert!(deduct(pos(10, 8), 3, false).is_err());
}

#[test]
fn ledger_balance_fixture() {
    let legs = [
        ledger_leg(pos(0, 0), pos(100, 0)),
        ledger_leg(pos(100, 0), pos(70, 0)),
        ledger_leg(pos(70, 0), pos(75, 0)),
    ];
    assert!(ledger_balances(0, &legs, 75));
    assert!(!ledger_balances(0, &legs, 74));
}

#[test]
fn physical_adjust_guards() {
    // Positive without unit cost -> 400 in Node.
    assert_eq!(
        validate_physical_adjust(pos(5, 0), 10, None, false),
        Err(StockError::UnitCostRequired)
    );
    assert!(validate_physical_adjust(pos(5, 0), 10, Some(15000), false).is_ok());
    // Removing 9 of 10 available = destructive.
    assert_eq!(
        validate_physical_adjust(pos(10, 0), -9, None, false),
        Err(StockError::DestructiveAdjustNeedsConfirm)
    );
    assert!(validate_physical_adjust(pos(10, 0), -9, None, true).is_ok());
    assert!(validate_physical_adjust(pos(10, 0), -8, None, false).is_ok());
    // Reserved >= on-hand: any removal destructive.
    assert!(validate_physical_adjust(pos(5, 5), -1, None, false).is_err());
}

#[test]
fn low_stock_uses_available() {
    assert!(is_low_stock(pos(10, 9), 1));
    assert!(!is_low_stock(pos(10, 0), 1));
}
