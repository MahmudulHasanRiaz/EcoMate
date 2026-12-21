//! Golden parity harness (PLAN section 11): same corpus -> Node
//! (reference) + Rust, diff status/body/headers/side-effects,
//! normalizing only ids/timestamps/tokens.

pub mod corpus;
pub mod diff;
pub mod normalize;
pub mod report;
pub mod runner;
