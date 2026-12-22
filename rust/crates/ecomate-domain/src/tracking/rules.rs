//! Pure tracking rules: chronological order, exact-duplicate
//! removal, latest-status derivation. Courier status *mapping*
//! lives in domain::courier (111-entry Node table); this module
//! only orders/dedupes the raw history.

use super::model::TrackingEvent;

/// Sort ascending by time (stable) and drop exact duplicates
/// (same status+message+time), which couriers re-send on poll.
pub fn normalize_history(mut events: Vec<TrackingEvent>) -> Vec<TrackingEvent> {
    events.sort_by_key(|e| e.at_ms);
    events.dedup();
    events
}

/// Latest event by time, if any.
pub fn latest(events: &[TrackingEvent]) -> Option<&TrackingEvent> {
    events.iter().max_by_key(|e| e.at_ms)
}
