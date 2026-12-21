//! Stock / inventory pure logic (Batch 2 lane C).
//!
//! Node evidence (main 69d487c): `apps/backend/src/stock/stock.service.ts`
//! (managed + physical stock, reservation trio), physical-inventory
//! controller (destructive-adjust guard ratio 0.9, unitCost required on
//! positive adjust), inventory controller (adjust/ledger/transfer/
//! reconcile/valuation routes).
//!
//! Model: two stock kinds. Managed stock lives on Product/Variant
//! (`managedStockQuantity`, `reservedStock`); physical stock lives per
//! warehouse/bin (`PhysicalInventory.quantity`, `reservedQuantity`) with a
//! `PhysicalInventoryLedger` leg per real movement. Available =
//! on-hand - reserved. A reservation only succeeds against available
//! stock; a deduction that consumes a reservation decrements both
//! quantity and reserved; scrap/guard deductions may not eat reserved.

pub mod errors;
pub mod model;
pub mod rules;
#[cfg(test)]
mod tests;

pub use errors::StockError;
pub use model::StockPosition;
pub use rules::{
    LedgerLeg, deduct, is_low_stock, ledger_balances, ledger_leg, release, reserve,
    validate_physical_adjust,
};
