//! Console-inbox pure rules (Node console-inbox.controller.ts +
//! console-inbox.service.ts, main 69d487c): role matrix differs
//! from the platform default — conversation/tag/reply writes are
//! SUPERADMIN+SUPPORT (BILLING reads, never replies), channel
//! connect/disconnect + website toggle SUPERADMIN only.

/// Conversation/tag/saved-reply writes (Node WRITE_ROLES local).
pub const INBOX_WRITE_ROLES: [&str; 2] = ["SUPERADMIN", "SUPPORT"];

/// Channel admin (Node CHANNEL_ADMIN_ROLES).
pub const CHANNEL_ADMIN_ROLES: [&str; 1] = ["SUPERADMIN"];

pub const SYSTEM_TENANT_SLUG: &str = "ecomate-support";
pub const SYSTEM_TENANT_NAME: &str = "EcoMate Support";

/// System tenant owner email (env PLATFORM_ADMIN_EMAIL, Node
/// systemTenantOwnerEmail).
pub fn system_tenant_owner_email() -> String {
    std::env::var("PLATFORM_ADMIN_EMAIL")
        .ok()
        .map(|v| v.trim().to_ascii_lowercase())
        .filter(|v| !v.is_empty())
        .unwrap_or_else(|| "support@ecomate.bd".to_string())
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]
mod tests {
    use super::*;

    #[test]
    fn roles() {
        // BILLING must never reply to a customer (Node matrix).
        assert!(!INBOX_WRITE_ROLES.contains(&"BILLING"));
        assert!(INBOX_WRITE_ROLES.contains(&"SUPPORT"));
        assert_eq!(CHANNEL_ADMIN_ROLES, ["SUPERADMIN"]);
        assert_eq!(SYSTEM_TENANT_SLUG, "ecomate-support");
    }
}
