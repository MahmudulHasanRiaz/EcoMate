//! Marketing attribution model. Node: marketing module
//! (96 routes, largest tenant module).

/// Attribution inputs, epoch millis + poisha.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Attribution {
    /// Ad click time.
    pub click_at_ms: i64,
    /// Order time.
    pub order_at_ms: i64,
    /// Attribution window length in days.
    pub window_days: i64,
}
