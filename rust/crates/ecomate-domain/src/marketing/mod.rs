//! Marketing pure logic: attribution window, exact ROAS.
//! Node: marketing module (96 routes).

pub mod errors;
pub mod model;
pub mod rules;
#[cfg(test)]
mod tests;

pub use errors::MarketingError;
pub use model::Attribution;
pub use rules::{in_attribution_window, roas_bps};
