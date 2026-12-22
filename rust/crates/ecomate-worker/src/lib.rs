//! Jobs/queues/schedulers, tenant fairness, bounded CPU pool.
//! PLAN section 8; BullMQ compatibility decision in
//! `rust/WORKER-QUEUES.md`.
//!
//! Architecture hard rule: PLAN section 2 (more organized than
//! NestJS, idiomatic Rust, maintenance easy at scale).

/// Crate name, for boot log / metrics labels.
pub const CRATE_NAME: &str = "ecomate-worker";

pub mod producer;
pub mod queues;
pub mod runtime;
