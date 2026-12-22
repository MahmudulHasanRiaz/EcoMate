//! Jobs pure rules: job name shape.

/// Job name: lowercase kebab identifier.
pub fn job_name_ok(name: &str) -> bool {
    !name.is_empty()
        && name.len() <= 64
        && name
            .bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]
mod tests {
    use super::*;

    #[test]
    fn job_names() {
        assert!(job_name_ok("tls-health"));
        assert!(!job_name_ok("TLS Health"));
    }
}
