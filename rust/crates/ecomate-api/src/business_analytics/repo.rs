//! Business-analytics: composed money services (pnl/sales/customers/
//! marketing/inventory/expenses/reconciliation) remain 501 — each is
//! a multi-thousand-line Node service with cache/envelope/rollup
//! legs; faking aggregates would break money parity. Filter DTO
//! validation (dto.rs) is implemented so bad input 400s Node-exact.
