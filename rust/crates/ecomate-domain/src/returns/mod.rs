//! Returns/refunds pure logic: exact-poisha refund ceiling.
//! Node: returns (7) + refunds (4) + exchange (4) routes.

pub mod errors;
pub mod model;
pub mod rules;
#[cfg(test)]
mod tests;

pub use errors::ReturnsError;
pub use model::RefundBasis;
pub use rules::{refundable_poisha, validate_refund};
