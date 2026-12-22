//! Auth-me pure rules: platform role vocabulary.

/// Known platform roles (Node roles.decorator / matrix).
pub const PLATFORM_ROLES: [&str; 4] = ["SUPERADMIN", "BILLING", "SUPPORT", "READONLY"];

/// Role allowlist.
pub fn role_known(role: &str) -> bool {
    PLATFORM_ROLES.contains(&role)
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]
mod tests {
    use super::*;

    #[test]
    fn roles() {
        assert!(role_known("READONLY"));
        assert!(!role_known("ADMIN"));
    }
}
