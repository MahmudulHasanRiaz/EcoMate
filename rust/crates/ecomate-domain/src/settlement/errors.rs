//! Typed settlement errors (Node BadRequest messages preserved).

use thiserror::Error;

/// Settlement domain error.
#[derive(Debug, Clone, PartialEq, Eq, Error)]
pub enum SettlementError {
    /// Finance-rule netRule not in Node allowlist.
    #[error(
        "netRule must be one of declared_field, collected_minus_charges, billing_when_no_collection, component_sum"
    )]
    InvalidNetRule,
    /// Courier not in SUPPORTED_COURIERS (message carries the list).
    #[error("Unknown courier \"{0}\". Supported couriers: {1}.")]
    UnknownCourier(String, String),
    /// Customer-credit amount invalid (Node exact message).
    #[error("Credit amount must be a positive amount with at most 2 decimal places")]
    InvalidCreditAmount,
}
