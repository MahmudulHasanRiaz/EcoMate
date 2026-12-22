//! Courier, payment gateways, Meta/WhatsApp, SMS, SMTP, external-store
//! sync (PLAN section 2). Batch 3 lane C lands the channels/webhooks
//! foundation: signature verification, envelopes, idempotency keys,
//! outbound retry policy. Provider API clients land per module with
//! golden parity ticks; no live provider call happens here yet.

pub mod outbound;
pub mod seams;
pub mod webhook;

/// Crate name, for boot log / metrics labels.
pub const CRATE_NAME: &str = "ecomate-integrations";
