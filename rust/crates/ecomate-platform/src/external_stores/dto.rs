//! External-stores pure rules: claim lease shape.

/// Claim lease seconds default (worker claim window).
pub const CLAIM_LEASE_SECONDS: i64 = 120;

/// Lease live check (unix millis).
pub fn lease_active(expires_at_ms: Option<i64>, now_ms: i64) -> bool {
    expires_at_ms.is_some_and(|exp| exp > now_ms)
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]
mod tests {
    use super::*;

    #[test]
    fn lease() {
        assert!(lease_active(Some(1_000), 999));
        assert!(!lease_active(Some(1_000), 1_000));
        assert!(!lease_active(None, 0));
    }
}
