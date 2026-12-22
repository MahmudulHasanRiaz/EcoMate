//! Ops pure rules (Node search.controller.ts).

/// Search q: required, 2–100 chars (Node contract comment).
pub fn validate_search_q(q: Option<&str>) -> Result<String, &'static str> {
    let q = q.unwrap_or("").trim();
    if q.chars().count() < 2 || q.chars().count() > 100 {
        return Err("q must be 2-100 characters");
    }
    Ok(q.to_string())
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]
mod tests {
    use super::*;

    #[test]
    fn search_q_bounds() {
        assert!(validate_search_q(Some("ab")).is_ok());
        assert!(validate_search_q(Some("a")).is_err());
        assert!(validate_search_q(None).is_err());
        assert!(validate_search_q(Some(&"x".repeat(101))).is_err());
    }
}
