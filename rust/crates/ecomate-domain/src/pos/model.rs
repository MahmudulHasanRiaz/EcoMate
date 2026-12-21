//! POS types: sale lines, payments, session.

use rust_decimal::Decimal;
use serde::{Deserialize, Serialize};

/// One POS sale line. Money exact Decimal (poisha).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SaleLine {
    /// Product/variant identifier.
    pub item_id: String,
    /// Unit price.
    pub unit_price: Decimal,
    /// Quantity (>0).
    pub quantity: i64,
    /// Per-line discount amount (>=0, <= line gross).
    pub discount: Decimal,
}

/// POS payment leg.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PosPayment {
    /// Method name (CASH/CARD/MOBILE/... Node vocabulary).
    pub method: String,
    /// Amount paid.
    pub amount: Decimal,
}

/// Computed POS sale totals.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SaleTotals {
    /// Sum of line gross.
    pub subtotal: Decimal,
    /// Sum of line discounts + order discount.
    pub discount_total: Decimal,
    /// Payable total = subtotal - discount_total, floored 0.
    pub total: Decimal,
}

/// POS session (register shift) state.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum SessionState {
    /// Open register session.
    Open,
    /// Closed; totals reconciled.
    Closed,
}
