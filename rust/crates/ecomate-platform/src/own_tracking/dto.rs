//! Own-tracking pure rules: event name shape for public capture.

/// Tracking event name: lowercase snake identifier, 1–64 chars.
pub fn event_name_ok(name: &str) -> bool {
    !name.is_empty()
        && name.len() <= 64
        && name
            .bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'_')
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]
mod tests {
    use super::*;

    #[test]
    fn event_names() {
        assert!(event_name_ok("page_view"));
        assert!(!event_name_ok("Page View"));
    }
}
