//! Domains pure rules: hostname shape for custom-domain intake.

/// Hostname shape: labels [a-z0-9-], no leading/trailing hyphen or
/// dot, at least one dot, total <= 253 (DNS limits).
pub fn hostname_shape_ok(host: &str) -> bool {
    let h = host.trim().to_lowercase();
    if h.is_empty() || h.len() > 253 || !h.contains('.') {
        return false;
    }
    h.split('.').all(|label| {
        !label.is_empty()
            && label.len() <= 63
            && !label.starts_with('-')
            && !label.ends_with('-')
            && label
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b == b'-')
    })
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]
mod tests {
    use super::*;

    #[test]
    fn hostname_rules() {
        assert!(hostname_shape_ok("shop.example.com"));
        assert!(!hostname_shape_ok("localhost"));
        assert!(!hostname_shape_ok("-bad.example.com"));
        assert!(!hostname_shape_ok("bad..example.com"));
        assert!(!hostname_shape_ok("exa mple.com"));
    }
}
