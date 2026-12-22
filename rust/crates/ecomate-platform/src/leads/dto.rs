//! Leads pure rules (Node leads.service.ts claim lock, D5).

/// Claim lock window seconds (Node LEAD_CLAIM_TTL_SECONDS).
pub const LEAD_CLAIM_TTL_SECONDS: i64 = 90;

/// A claim is live only while unexpired (Node isLeadClaimActive).
/// Times are unix millis.
pub fn claim_active(claimed_by: Option<&str>, expires_at_ms: Option<i64>, now_ms: i64) -> bool {
    match (claimed_by, expires_at_ms) {
        (Some(_), Some(exp)) => exp > now_ms,
        _ => false,
    }
}

/// Who may claim: unclaimed, expired, or already the caller
/// (re-claim = heartbeat; Node conditional UPDATE semantics).
pub fn claim_allowed(
    claimed_by: Option<&str>,
    expires_at_ms: Option<i64>,
    caller_id: &str,
    now_ms: i64,
) -> bool {
    if !claim_active(claimed_by, expires_at_ms, now_ms) {
        return true;
    }
    claimed_by == Some(caller_id)
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]
mod tests {
    use super::*;

    #[test]
    fn claim_window() {
        assert!(claim_active(Some("a"), Some(1_000), 999));
        assert!(!claim_active(Some("a"), Some(1_000), 1_000));
        assert!(!claim_active(None, Some(1_000), 0));
        assert!(claim_allowed(Some("a"), Some(1_000), "b", 1_500));
        assert!(!claim_allowed(Some("a"), Some(1_000), "b", 500));
        assert!(claim_allowed(Some("a"), Some(1_000), "a", 500));
    }
}
