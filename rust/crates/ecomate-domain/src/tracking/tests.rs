use super::model::{TrackingEvent, is_terminal};
use super::rules::{latest, normalize_history};

fn ev(status: &str, at_ms: i64) -> TrackingEvent {
    TrackingEvent {
        status: status.into(),
        message: status.into(),
        at_ms,
    }
}

#[test]
fn history_sorted_and_deduped() {
    let h = normalize_history(vec![
        ev("delivered_customer", 300),
        ev("pending", 100),
        ev("pending", 100),
        ev("in_transit", 200),
    ]);
    assert_eq!(h.len(), 3);
    assert_eq!(h[0].status, "pending");
    assert_eq!(
        latest(&h).map(|e| e.status.as_str()),
        Some("delivered_customer")
    );
}

#[test]
fn terminal_states() {
    assert!(is_terminal("Delivered"));
    assert!(is_terminal("delivered_customer"));
    assert!(!is_terminal("in_transit"));
}
