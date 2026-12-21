//! Typed courier errors (Node messages preserved where extracted).

use thiserror::Error;

/// Courier domain error.
#[derive(Debug, Clone, PartialEq, Eq, Error)]
pub enum CourierError {
    /// Courier not in SUPPORTED_COURIERS.
    #[error("Unknown courier \"{0}\"")]
    UnknownCourier(String),
    /// Carrybee collectable cap (Node pre-flight message, exact).
    #[error(
        "Carrybee: field 'collectable_amount' exceeds maximum 100000 — order value {0} cannot be collected in one shipment"
    )]
    CarrybeeCollectableCap(i128),
}
