//! Usage pure rules: limit-override key shape.

/// Override key: lowercase snake/kebab identifier, 1–64 chars.
pub fn override_key_ok(key: &str) -> bool {
    !key.is_empty()
        && key.len() <= 64
        && key
            .bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'_' || b == b'-')
        && key.as_bytes()[0].is_ascii_lowercase()
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]
mod tests {
    use super::*;

    #[test]
    fn override_keys() {
        assert!(override_key_ok("orders_per_month"));
        assert!(!override_key_ok("Orders"));
        assert!(!override_key_ok(""));
        assert!(!override_key_ok("9lives"));
    }
}
