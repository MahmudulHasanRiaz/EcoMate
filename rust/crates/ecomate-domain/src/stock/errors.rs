//! Typed stock errors.

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum StockError {
    /// Quantity must be positive for reserve/release/deduct.
    NonPositiveQuantity,
    /// Not enough available stock to reserve.
    InsufficientAvailable { available: i64, requested: i64 },
    /// Release/consume more than reserved.
    ExceedsReserved { reserved: i64, requested: i64 },
    /// Deduction would drive on-hand negative.
    InsufficientOnHand { on_hand: i64, requested: i64 },
    /// Positive physical adjust without unit cost (Node: 400
    /// "Unit cost is required when adding stock").
    UnitCostRequired,
    /// Negative adjust wipes >= 90% of available without confirmation.
    DestructiveAdjustNeedsConfirm,
}
