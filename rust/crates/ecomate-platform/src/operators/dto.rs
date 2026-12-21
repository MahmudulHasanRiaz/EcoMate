//! Operators (platform users) shapes. Password/MFA material is
//! NEVER selected (Node users reads exclude credential columns).

use serde::Deserialize;

/// Platform roles (Node ROLE_MATRIX keys; matrix body next slice).
pub const PLATFORM_ROLES: [&str; 4] = ["SUPERADMIN", "BILLING", "SUPPORT", "READONLY"];

/// GET /api/users query.
#[derive(Debug, Default, Deserialize)]
pub struct OperatorListQuery {
    /// Page.
    pub page: Option<String>,
    /// Limit.
    pub limit: Option<String>,
    /// Role filter.
    pub role: Option<String>,
    /// Status filter.
    pub status: Option<String>,
    /// Search name/email.
    pub search: Option<String>,
}
