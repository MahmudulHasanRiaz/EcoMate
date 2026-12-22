//! Plan-change pure rules: request/quote action gates.
//! Status vocabulary provisional until service extraction at leg
//! landing (named gap in SAAS-SWEEP-COVERAGE.md).

/// Actions allowed from a pending request.
pub fn action_allowed(status: &str, action: &str) -> bool {
    match action {
        "approve-payment" | "reject" | "apply" => status == "PENDING",
        "accept" | "decline" | "send" => matches!(status, "DRAFT" | "SENT"),
        _ => false,
    }
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]
mod tests {
    use super::*;

    #[test]
    fn action_gates() {
        assert!(action_allowed("PENDING", "apply"));
        assert!(!action_allowed("APPLIED", "apply"));
        assert!(action_allowed("SENT", "accept"));
    }
}
