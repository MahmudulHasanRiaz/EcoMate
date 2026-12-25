//! Operator identity + role gates (Node: CentralSessionAuthGuard +
//! RolesGuard; READ_ROLES in auth/roles.decorator.ts). The session
//! guard lane inserts `OperatorContext` as an axum Extension after
//! validating the central Better Auth session; absent = 401 here
//! (fail closed, never a default operator).

use axum::extract::Extension;
use ecomate_core::error::HttpError;

use crate::error::ApiError;

/// Authenticated platform operator (Node `CurrentPlatformUser`).
#[derive(Debug, Clone, Default)]
pub struct OperatorContext {
    /// Central user id (== PlatformUser.id invariant in Node).
    /// NOTE: central ids are 32-char alphanumeric (generateId),
    /// NOT uuids — never UUID-gate lookups on this id.
    pub id: String,
    /// Platform role: SUPERADMIN / BILLING / SUPPORT / READONLY.
    pub role: String,
    /// Session display name (for /auth/me full-shape fallback).
    pub name: String,
    /// Session email (for /auth/me full-shape fallback).
    pub email: String,
    /// Session twoFactorEnabled (console /auth/me reads it).
    pub two_factor_enabled: bool,
    /// Session is an impersonation session: exempt from the MFA
    /// required gate, barred from MFA policy/reset actions.
    pub impersonated: bool,
}

/// Roles allowed to READ operator data (Node READ_ROLES; READONLY
/// deliberately absent — login + own profile only).
pub const READ_ROLES: [&str; 3] = ["SUPERADMIN", "BILLING", "SUPPORT"];

/// Require an operator with one of `roles`.
pub fn require_roles(
    ctx: &Option<Extension<OperatorContext>>,
    roles: &[&str],
) -> Result<OperatorContext, ApiError> {
    let op = ctx
        .as_ref()
        .map(|Extension(o)| o.clone())
        .ok_or_else(|| ApiError(HttpError::unauthorized("Unauthorized")))?;
    if roles.contains(&op.role.as_str()) {
        Ok(op)
    } else {
        Err(ApiError(HttpError::forbidden("Forbidden")))
    }
}

/// Roles allowed to WRITE operator data (Node WRITE_ROLES /
/// EXPORT_ROLES / add-on & pricing writes: SUPERADMIN + BILLING).
pub const WRITE_ROLES: [&str; 2] = ["SUPERADMIN", "BILLING"];

/// SUPERADMIN-only writes (commercial-config, rate-cards, basket,
/// domains config — Node controllers, wave 5 lane C evidence).
pub const SUPERADMIN_ONLY: [&str; 1] = ["SUPERADMIN"];

/// Require READ_ROLES.
pub fn require_read(ctx: &Option<Extension<OperatorContext>>) -> Result<OperatorContext, ApiError> {
    require_roles(ctx, &READ_ROLES)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn ctx(role: &str) -> Option<Extension<OperatorContext>> {
        Some(Extension(OperatorContext {
            id: "op-1".into(),
            role: role.into(),
            ..Default::default()
        }))
    }

    #[test]
    fn readonly_cannot_read_operator_data() {
        assert!(require_read(&ctx("READONLY")).is_err());
        assert!(require_read(&ctx("SUPPORT")).is_ok());
        assert!(require_read(&None).is_err());
    }
}
