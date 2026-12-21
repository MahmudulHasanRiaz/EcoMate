//! Payments / gateways pure logic (Batch 2 lane C).
//!
//! Node evidence (main 69d487c):
//! - `payments/payments-drizzle.repository.ts` create/verify money closure:
//!   order row FOR UPDATE, ownership/token gate (404, never 403 leak),
//!   non-zero amount, negative needs notes, partial-payment first leg
//!   minimum, staff gateway required + known, manual+customer needs
//!   account, status = manual ? (staff auto-verified ? PAID : PENDING)
//!   : PAID, PENDING needs transactionId, exact money rounded once.
//! - verify: VOID terminal, only PAID/FAILED settable, order
//!   paymentStatus recomputed from PAID sum (PAYMENT_PENDING / PAID /
//!   PARTIAL_PAID), overpay grant exactly-once after lock re-read.
//! - `payments.service.ts`: idempotency by (orderId, gatewayCode,
//!   transactionId) excluding VOID; same txn id + different amount = 409.
//! - `gateways/gateway-config.controller.ts`: public list = enabled +
//!   showOnStorefront (or showOnPos for ?surface=pos), entitled, PipraPay
//!   hidden while unconfigured, credentials never returned; payment-form
//!   = enabled + showOnAdmin set, deactivated settlement account reads
//!   as unmapped. Admin-only gateways never reach public surfaces.
//!
//! Money is integer poisha (i128) here; taka strings convert at edges.

pub mod errors;
pub mod model;
pub mod rules;
#[cfg(test)]
mod tests;

pub use errors::PaymentError;
pub use model::{
    CreatePaymentInput, GatewaySurface, GatewayVisibility, OrderPaymentStatus, PaymentStatus,
};
pub use rules::{
    create_payment_status, dedupe_decision, gateway_visible, order_payment_status,
    overpay_grant_poisha, verify_transition,
};
