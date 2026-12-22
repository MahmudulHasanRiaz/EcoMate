//! Refund ceiling: never refund more than paid minus prior
//! refunds minus return shipping; floor at zero. Exact poisha,
//! no float (Boss money rule; Node float divergences reported,
//! never replicated).

use super::errors::ReturnsError;
use super::model::RefundBasis;

/// Maximum refundable amount in poisha (>= 0).
pub fn refundable_poisha(basis: RefundBasis) -> i128 {
    (basis.paid_poisha - basis.already_refunded_poisha - basis.return_shipping_poisha).max(0)
}

/// Validate a requested refund against the ceiling.
pub fn validate_refund(basis: RefundBasis, requested_poisha: i128) -> Result<(), ReturnsError> {
    if requested_poisha <= 0 {
        return Err(ReturnsError::NonPositive);
    }
    if requested_poisha > refundable_poisha(basis) {
        return Err(ReturnsError::ExceedsRefundable);
    }
    Ok(())
}
