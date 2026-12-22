//! Returns/refunds money model, integer poisha only.
//! Node: returns (7 routes) + refunds (4) + exchange (4).

/// Refundable ceiling inputs, all poisha.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct RefundBasis {
    /// Amount actually paid by the customer.
    pub paid_poisha: i128,
    /// Already refunded against this order/return.
    pub already_refunded_poisha: i128,
    /// Return shipping charged back to customer, if any.
    pub return_shipping_poisha: i128,
}
