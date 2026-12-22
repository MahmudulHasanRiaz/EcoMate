//! Tracking event model. Node: tracking module (24 routes),
//! courier tracking history entries {status, message, time}.

/// One courier tracking history entry, epoch millis.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TrackingEvent {
    /// Raw courier status string, verbatim.
    pub status: String,
    /// Human message, verbatim.
    pub message: String,
    /// Event time, epoch milliseconds.
    pub at_ms: i64,
}

/// Terminal delivery states: no later event may move past these
/// except an explicit return leg (handled by returns module).
pub fn is_terminal(status: &str) -> bool {
    matches!(
        status.trim().to_ascii_lowercase().as_str(),
        "delivered" | "delivered_customer" | "cancelled" | "returned"
    )
}
