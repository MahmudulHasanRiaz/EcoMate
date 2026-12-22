//! Console-inbox pure rules: channel names (Node inbox channels).

/// Known channel keys for connect-intent.
pub const CHANNELS: [&str; 5] = ["messenger", "instagram", "whatsapp", "tiktok", "website"];

/// Channel key allowlist.
pub fn channel_ok(channel: &str) -> bool {
    CHANNELS.contains(&channel)
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]
mod tests {
    use super::*;

    #[test]
    fn channels() {
        assert!(channel_ok("messenger"));
        assert!(!channel_ok("telegram"));
    }
}
