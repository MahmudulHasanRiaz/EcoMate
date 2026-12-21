//! Stock position value object.

/// One stock position (managed or physical — same arithmetic).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct StockPosition {
    pub on_hand: i64,
    pub reserved: i64,
}

impl StockPosition {
    /// Sellable/reservable units: on-hand minus reserved.
    pub fn available(&self) -> i64 {
        self.on_hand - self.reserved
    }
}
