//! Typed billing errors; messages mirror Node where extracted.

use thiserror::Error;

/// Billing domain error.
#[derive(Debug, Clone, PartialEq, Eq, Error)]
pub enum BillingError {
    /// Unknown invoice status filter (Node message exact).
    #[error("Unknown invoice status")]
    UnknownInvoiceStatus,
    /// Unknown proof status filter (Node message exact).
    #[error("Unknown payment proof status")]
    UnknownProofStatus,
    /// Unknown subscription status filter (Node message exact).
    #[error("Unknown subscription status")]
    UnknownSubscriptionStatus,
    /// Percent coupon above 100 (Node message exact).
    #[error("Percent coupons cannot exceed 100")]
    PercentCouponTooLarge,
    /// MONTHS coupon without durationMonths (Node message exact).
    #[error("durationMonths is required for MONTHS coupons")]
    DurationMonthsRequired,
    /// Metered invoice without a usage reading: never guess.
    #[error("No usage reading for meter \"{0}\" — refusing to bill from a guessed number")]
    MissingUsage(String),
    /// Priced limit without a held reading: never guess.
    #[error("No held reading for priced limit \"{0}\" — refusing to bill from a guessed number")]
    MissingHeld(String),
    /// Unknown meter key.
    #[error("Unknown meter key \"{0}\"")]
    UnknownMeter(String),
    /// Negative money where Node requires non-negative finite.
    #[error("{0} must be a non-negative finite number")]
    NegativeAmount(&'static str),
    /// Rollback refused once business data exists (Node exact).
    #[error("Tenant already contains business data; refusing to roll back the bootstrap seed")]
    RollbackRefused,
    /// Invalid state transition.
    #[error("invalid transition from {from} via {event}")]
    InvalidTransition {
        /// Current state label.
        from: &'static str,
        /// Attempted event label.
        event: &'static str,
    },
}
