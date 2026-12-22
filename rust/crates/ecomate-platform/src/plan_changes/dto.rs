//! Plan-change pure rules: request/quote action gates.
//! Vocabulary verified wave 8 lane C (main 69d487c): request
//! PENDING/APPLIED/REJECTED; quote DRAFT/SENT/ACCEPTED/
//! DECLINED/EXPIRED. Send = DRAFT only; decline = DRAFT|SENT;
//! accept = SENT only.

/// Actions allowed from a pending request.
pub fn action_allowed(status: &str, action: &str) -> bool {
    match action {
        "approve-payment" | "reject" | "apply" => status == "PENDING",
        "send" => status == "DRAFT",
        "accept" => status == "SENT",
        "decline" => matches!(status, "DRAFT" | "SENT"),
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
        assert!(!action_allowed("DRAFT", "accept"));
        assert!(action_allowed("DRAFT", "send"));
        assert!(!action_allowed("SENT", "send"));
    }
}
