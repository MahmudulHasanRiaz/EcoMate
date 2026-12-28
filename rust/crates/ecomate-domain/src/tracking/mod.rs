//! Tracking pure logic: history ordering/dedupe, terminal states.
//! Node: tracking module (24 routes). Status mapping itself is
//! domain::courier; SQL legs land with the api sweep handlers.

pub mod errors;
pub mod groups;
pub mod model;
pub mod rules;
#[cfg(test)]
mod tests;

pub use errors::TrackingError;
pub use model::{TrackingEvent, is_terminal};
pub use rules::{latest, normalize_history};
