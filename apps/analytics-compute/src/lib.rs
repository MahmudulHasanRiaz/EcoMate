//! Analytics compute core — pure Rust port of the EcoMate business
//! analytics compute layer.
//!
//! Ports (exact semantics, integer-cents / `Decimal` arithmetic — never
//! float for money):
//!
//! * `metric` — `metric-contract.ts`: lifecycle vocabulary, Delivered
//!   recognition gate, return/refund crossover (D7), discount allocation
//!   (leftover-cent largest-remainder), cost states, marketing spend-date
//!   strictness, movement thresholds, shipping-refund inference, TBC
//!   bridge (D12), margins.
//! * `return_impact` — `common/finance/return-impact.ts`: item-level
//!   received returns, damage splits, kept quantities.
//! * `pnl` — `computePnl` / `summariseExpenses` / gap reasons from
//!   `analytics-pnl.service.ts`, sequential **and** Rayon-parallel
//!   (`compute_pnl_parallel`, bit-identical by construction).
//! * `fulfillment` — `settleOrder` / `computeFulfillment` from
//!   `analytics-fulfillment.service.ts` (+ R11 leak guard).
//! * `settlement` — `settlement-source.ts`: COD collection seam,
//!   `actualCodSettlement` (|codPosition| ≤ 0.01 rule).
//! * `marketing` — `aggregateSourceRevenue`, `computeSegmentRevenue`,
//!   `computeUnrecognisedSpend` from `analytics-marketing.service.ts`.
//!
//! The DB reads, Nest wiring, caching and envelopes stay in TypeScript;
//! this crate is pure compute. The Node.js boundary is `boundary`
//! (JSON in / JSON out, money as strings — never `f64`, per current
//! rust_decimal guidance) with the napi-rs binding in `napi` behind the
//! `napi` Cargo feature.

pub mod boundary;
pub mod error;
pub mod fulfillment;
pub mod marketing;
pub mod metric;
pub mod money;
pub mod pnl;
pub mod product_pnl;
pub mod return_impact;
pub mod settlement;
pub mod time;

#[cfg(feature = "napi")]
pub mod napi;

pub use error::ComputeError;
