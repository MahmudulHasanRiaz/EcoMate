//! Typed POS errors; messages mirror Node pos-orders service.

use thiserror::Error;

/// POS domain error.
#[derive(Debug, Error, PartialEq, Eq)]
pub enum PosError {
    /// Payments do not sum exactly to the order total.
    #[error("Payments must sum exactly to the order total {total}, got {paid}")]
    PaymentMismatch {
        /// Order total (exact decimal string).
        total: String,
        /// Sum of payments.
        paid: String,
    },
    /// Sale validation failed.
    #[error("{0}")]
    Sale(String),
    /// Session state invalid for the action.
    #[error("{0}")]
    Session(String),
}
