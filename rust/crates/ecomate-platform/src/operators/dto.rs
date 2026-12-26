//! Operators (platform users) shapes + DTO validation. Password/MFA
//! material is NEVER selected, returned or logged (Node users reads
//! exclude credential columns; Better Auth owns credentials).

use serde::Deserialize;
use serde_json::{Value, json};

use crate::error::ApiError;
use ecomate_core::error::HttpError;

/// Platform roles (Node ROLE_MATRIX keys).
pub const PLATFORM_ROLES: [&str; 4] = ["SUPERADMIN", "BILLING", "SUPPORT", "READONLY"];
/// Platform statuses (Node PlatformStatusDto).
pub const PLATFORM_STATUSES: [&str; 2] = ["ACTIVE", "DISABLED"];
/// Node PLATFORM_MIN_PASSWORD_LENGTH.
pub const MIN_PASSWORD_LEN: usize = 12;

pub fn bad(m: impl Into<String>) -> ApiError {
    ApiError(HttpError::bad_request(m))
}
pub fn conflict(m: impl Into<String>) -> ApiError {
    ApiError(HttpError::conflict(m))
}
/// Honest conditional 501: named absent external seam, never fake.
pub fn seam(what: &str) -> ApiError {
    ApiError(HttpError::new(
        501,
        format!("{what} seam is not wired in Rust (conditional 501; no partial write)"),
    ))
}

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

/// Pragmatic @IsEmail parity (validator.js shape, common cases;
/// same rule as internal/validate.rs).
pub fn is_email(v: &str) -> bool {
    let v = v.trim();
    if v.len() > 254 || v.contains(char::is_whitespace) {
        return false;
    }
    let Some((local, domain)) = v.rsplit_once('@') else {
        return false;
    };
    !local.is_empty()
        && local.len() <= 64
        && !local.starts_with('.')
        && !local.ends_with('.')
        && domain.contains('.')
        && domain
            .split('.')
            .all(|p| !p.is_empty() && p.chars().all(|c| c.is_ascii_alphanumeric() || c == '-'))
        && domain
            .rsplit('.')
            .next()
            .is_some_and(|t| t.len() >= 2 && t.chars().all(|c| c.is_ascii_alphabetic()))
}

fn req_str(body: &Value, key: &str, min: usize, max: usize) -> Result<String, ApiError> {
    let v = body
        .get(key)
        .and_then(Value::as_str)
        .ok_or_else(|| bad(format!("{key} must be a string")))?;
    let n = v.chars().count();
    if n < min {
        return Err(bad(format!(
            "{key} must be longer than or equal to {min} characters"
        )));
    }
    if n > max {
        return Err(bad(format!(
            "{key} must be shorter than or equal to {max} characters"
        )));
    }
    Ok(v.to_string())
}

fn opt_str(body: &Value, key: &str, min: usize, max: usize) -> Result<Option<String>, ApiError> {
    match body.get(key) {
        None | Some(Value::Null) => Ok(None),
        Some(_) => req_str(body, key, min, max).map(Some),
    }
}

fn req_email(body: &Value) -> Result<String, ApiError> {
    let v = req_str(body, "email", 1, 254)?;
    if !is_email(&v) {
        return Err(bad("email must be an email"));
    }
    Ok(v.trim().to_lowercase())
}

fn req_role(body: &Value) -> Result<String, ApiError> {
    let v = body.get("role").and_then(Value::as_str).ok_or_else(|| {
        bad("role must be one of the following values: SUPERADMIN, BILLING, SUPPORT, READONLY")
    })?;
    if PLATFORM_ROLES.contains(&v) {
        Ok(v.to_string())
    } else {
        Err(bad("Unknown user role"))
    }
}

/// CreateUserDto (password validated, never stored/logged here).
pub struct CreateUser {
    pub email: String,
    pub name: String,
    pub role: String,
}
pub fn parse_create(body: &Value) -> Result<CreateUser, ApiError> {
    let email = req_email(body)?;
    let name = req_str(body, "name", 1, 100)?;
    let role = req_role(body)?;
    // Password length only; value dropped immediately.
    let _ = req_str(body, "password", MIN_PASSWORD_LEN, 200)?;
    Ok(CreateUser { email, name, role })
}

/// InviteUserDto.
pub fn parse_invite(body: &Value) -> Result<CreateUser, ApiError> {
    Ok(CreateUser {
        email: req_email(body)?,
        name: req_str(body, "name", 1, 100)?,
        role: req_role(body)?,
    })
}

/// UpdateUserDto (all optional).
#[derive(Default)]
pub struct UpdateUser {
    pub name: Option<String>,
    pub role: Option<String>,
    pub status: Option<String>,
}
pub fn parse_update(body: &Value) -> Result<UpdateUser, ApiError> {
    let name = opt_str(body, "name", 1, 100)?;
    let role = match body.get("role") {
        None | Some(Value::Null) => None,
        Some(Value::String(v)) if PLATFORM_ROLES.contains(&v.as_str()) => Some(v.clone()),
        Some(_) => return Err(bad("Unknown user role")),
    };
    let status = match body.get("status") {
        None | Some(Value::Null) => None,
        Some(Value::String(v)) if PLATFORM_STATUSES.contains(&v.as_str()) => Some(v.clone()),
        Some(_) => return Err(bad("Unknown user status")),
    };
    Ok(UpdateUser { name, role, status })
}

/// AcceptInviteDto (token/password validated, never logged).
pub struct AcceptInvite {
    pub token: String,
    pub name: Option<String>,
}
pub fn parse_accept(body: &Value) -> Result<AcceptInvite, ApiError> {
    let token = req_str(body, "token", 1, usize::MAX)?;
    let _ = req_str(body, "password", MIN_PASSWORD_LEN, 200)?;
    let name = opt_str(body, "name", 1, 100)?;
    Ok(AcceptInvite { token, name })
}

/// ResetMfaDto reason (audit metadata only).
pub fn parse_reset_mfa(body: &Value) -> Result<Option<String>, ApiError> {
    opt_str(body, "reason", 0, 500)
}

/// Node ROLE_MATRIX (apps/platform-api/src/users/role-matrix.ts
/// on main), ported verbatim: descriptive data for the console;
/// the route guards enforce it. `note` omitted when absent (Node
/// optional field), never null.
pub fn role_matrix() -> Value {
    let cap = |area: &str, access: &str, note: Option<&str>| {
        let mut v = json!({ "area": area, "access": access });
        if let Some(note) = note {
            v["note"] = json!(note);
        }
        v
    };
    json!([
        {
            "role": "SUPERADMIN",
            "description": "Full platform control: every read, write and admin action.",
            "capabilities": [
                cap("Tenants", "full", None),
                cap("Billing", "full", None),
                cap("Plans", "full", None),
                cap("Domains", "full", None),
                cap("Usage", "full", None),
                cap("Metrics", "full", None),
                cap("Settings", "full", None),
                cap("Users", "full", None),
                cap("Audit", "full", Some("Includes CSV/JSON export.")),
                cap("Leads", "full", None),
                cap("Landing", "full", None),
                cap("Media", "full", None),
            ],
        },
        {
            "role": "BILLING",
            "description": "Money operations: billing, plans and usage writes.",
            "capabilities": [
                cap("Tenants", "write", Some("No delete, purge, impersonate, restore or owner-password reset.")),
                cap("Billing", "write", None),
                cap("Plans", "write", None),
                cap("Domains", "write", Some("Tenant domains only; no platform domain config.")),
                cap("Usage", "write", None),
                cap("Metrics", "read", None),
                cap("Settings", "read", None),
                cap("Users", "none", None),
                cap("Audit", "read", Some("Includes CSV/JSON export.")),
                cap("Leads", "write", None),
                cap("Landing", "write", None),
                cap("Media", "write", None),
            ],
        },
        {
            "role": "SUPPORT",
            "description": "Customer operations: tenant help actions and reads.",
            "capabilities": [
                cap("Tenants", "write", Some("Includes restore, impersonate and owner-password reset. No delete, purge, plan change or domain delete.")),
                cap("Billing", "write", Some("Approve/reject payment proofs only; no invoice, method, coupon or credit-note writes.")),
                cap("Plans", "read", None),
                cap("Domains", "write", Some("Tenant domains add and verify only; no config, no delete.")),
                cap("Usage", "read", None),
                cap("Metrics", "read", None),
                cap("Settings", "read", None),
                cap("Users", "none", None),
                cap("Audit", "read", Some("Search only; no export.")),
                cap("Leads", "write", Some("Status triage only.")),
                cap("Landing", "read", None),
                cap("Media", "read", None),
            ],
        },
        {
            "role": "READONLY",
            "description": "Login and own profile only; every other endpoint is 403.",
            "capabilities": [
                cap("Tenants", "none", None),
                cap("Billing", "none", None),
                cap("Plans", "none", None),
                cap("Domains", "none", None),
                cap("Usage", "none", None),
                cap("Metrics", "none", None),
                cap("Settings", "none", None),
                cap("Users", "none", None),
                cap("Audit", "none", None),
                cap("Leads", "none", None),
                cap("Landing", "none", None),
                cap("Media", "none", None),
            ],
        },
    ])
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn create_validation() {
        assert!(
            parse_create(
                &json!({"email":"a@b.co","name":"A","role":"SUPPORT","password":"123456789012"})
            )
            .is_ok()
        );
        assert!(
            parse_create(
                &json!({"email":"nope","name":"A","role":"SUPPORT","password":"123456789012"})
            )
            .is_err()
        );
        assert!(
            parse_create(
                &json!({"email":"a@b.co","name":"A","role":"X","password":"123456789012"})
            )
            .is_err()
        );
        assert!(
            parse_create(&json!({"email":"a@b.co","name":"A","role":"SUPPORT","password":"short"}))
                .is_err()
        );
    }
}
