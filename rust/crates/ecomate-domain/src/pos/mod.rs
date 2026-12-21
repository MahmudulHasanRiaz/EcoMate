//! POS pure logic: exact-poisha sale, payment reconciliation,
//! session close. Node: pos-orders/sessions (12 routes).

pub mod errors;
pub mod model;
pub mod rules;
#[cfg(test)]
mod tests;

pub use errors::PosError;
pub use model::{PosPayment, SaleLine, SaleTotals, SessionState};
pub use rules::{change_due, close_session, sale_totals, validate_payments_exact, validate_stock};
