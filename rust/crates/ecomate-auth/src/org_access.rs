//! Organization access control parity (AUTH-DESIGN §5; Node
//! `auth-options.ts` organization plugin, wave17-auth evidence).
//!
//! - `allowUserToCreateOrganization: false`, `creatorRole: owner`
//!   (provisioning is internal-only; the public create endpoint
//!   always refuses).
//! - `invitationExpiresIn: 60*60*48` (48 h).
//! - `membershipLimit: AUTH_MEMBERSHIP_LIMIT` (default 100, config.rs).
//! - `dynamicAccessControl: { enabled: true }`, teams OFF.
//! - Roles: owner=`ownerAc`, admin=`adminAc` (BA defaults over
//!   `defaultStatements`), cashier/packing_assistant/employee =
//!   staffRole verbatim: organization/member/invitation/team empty,
//!   `ac: ["read"]`. Customers are never members.
//! - Backend `computeEffectivePermissions` stays authoritative; these
//!   are coarse gates only.

use serde_json::Value;

/// BA `invitationExpiresIn` seconds (48 h).
pub const INVITATION_TTL_SECS: i64 = 60 * 60 * 48;

/// Static role names configured in auth-options.ts.
pub const STATIC_ROLES: [&str; 5] = ["owner", "admin", "cashier", "packing_assistant", "employee"];

/// BA organization `defaultStatements` (resource -> actions).
pub const STATEMENTS: &[(&str, &[&str])] = &[
    ("organization", &["update", "delete"]),
    ("member", &["create", "update", "delete"]),
    ("invitation", &["create", "cancel"]),
    ("team", &["create", "update", "delete"]),
    ("ac", &["create", "read", "update", "delete"]),
];

/// Whether `role` is a configured static role.
pub fn is_static_role(role: &str) -> bool {
    STATIC_ROLES.contains(&role)
}

/// Split a member.role value (BA allows comma-separated multi-role).
pub fn role_list(role: &str) -> Vec<&str> {
    role.split(',')
        .map(str::trim)
        .filter(|r| !r.is_empty())
        .collect()
}

/// Staff membership: any static staff role (Boss rule — org
/// switch only where the user is staff; customers never members,
/// unknown/dynamic-only roles fail closed like guard map_org_role).
pub fn is_staff_role(role: &str) -> bool {
    role_list(role).iter().any(|r| is_static_role(r))
}

/// Whether any role in the list is `owner`.
pub fn is_owner(role: &str) -> bool {
    role_list(role).contains(&"owner")
}

/// Static-role permission check. Unknown role/resource/action =
/// false (fail-closed, same posture as admin plugin note in Node).
pub fn static_has_permission(role: &str, resource: &str, action: &str) -> bool {
    match role {
        // ownerAc: every default statement.
        "owner" => STATEMENTS
            .iter()
            .any(|(r, acts)| *r == resource && acts.contains(&action)),
        // adminAc: everything except organization:delete.
        "admin" => {
            !(resource == "organization" && action == "delete")
                && STATEMENTS
                    .iter()
                    .any(|(r, acts)| *r == resource && acts.contains(&action))
        }
        // staffRole verbatim from auth-options.ts.
        "cashier" | "packing_assistant" | "employee" => resource == "ac" && action == "read",
        _ => false,
    }
}

/// Dynamic-role permission check against the stored JSON text
/// (`organizationRole.permission`, e.g. `{"member":["create"]}`).
/// Malformed JSON authorizes nothing.
pub fn dynamic_has_permission(permission_json: &str, resource: &str, action: &str) -> bool {
    let Ok(v) = serde_json::from_str::<Value>(permission_json) else {
        return false;
    };
    v.get(resource)
        .and_then(Value::as_array)
        .is_some_and(|acts| acts.iter().any(|a| a.as_str() == Some(action)))
}

/// Validate a client-supplied permission map against STATEMENTS.
/// Returns the normalized JSON text to store, or an error message.
pub fn validate_permission_map(v: &Value) -> Result<String, String> {
    let obj = v
        .as_object()
        .ok_or_else(|| "permission must be an object".to_string())?;
    for (resource, actions) in obj {
        let Some((_, allowed)) = STATEMENTS.iter().find(|(r, _)| r == resource) else {
            return Err(format!("Unknown resource: {resource}"));
        };
        let actions = actions
            .as_array()
            .ok_or_else(|| format!("permission.{resource} must be an array"))?;
        for a in actions {
            let a = a
                .as_str()
                .ok_or_else(|| format!("permission.{resource} entries must be strings"))?;
            if !allowed.contains(&a) {
                return Err(format!("Unknown action: {resource}:{a}"));
            }
        }
    }
    Ok(v.to_string())
}

/// Parse a stored permission JSON text back to a Value for output;
/// malformed stored data surfaces as an empty object, never panics.
pub fn permission_value(permission_json: &str) -> Value {
    serde_json::from_str(permission_json).unwrap_or_else(|_| serde_json::json!({}))
}

#[cfg(test)]
#[allow(clippy::panic, clippy::expect_used, clippy::unwrap_used)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn static_role_matrix() {
        assert!(static_has_permission("owner", "organization", "delete"));
        assert!(!static_has_permission("admin", "organization", "delete"));
        assert!(static_has_permission("admin", "organization", "update"));
        assert!(static_has_permission("admin", "member", "delete"));
        assert!(static_has_permission("admin", "ac", "create"));
        for staff in ["cashier", "packing_assistant", "employee"] {
            assert!(static_has_permission(staff, "ac", "read"), "{staff}");
            assert!(!static_has_permission(staff, "ac", "create"), "{staff}");
            assert!(!static_has_permission(staff, "member", "create"), "{staff}");
            assert!(
                !static_has_permission(staff, "invitation", "create"),
                "{staff}"
            );
            assert!(
                !static_has_permission(staff, "organization", "update"),
                "{staff}"
            );
        }
        // Fail-closed: unknown role / resource / action.
        assert!(!static_has_permission("member", "ac", "read"));
        assert!(!static_has_permission("owner", "billing", "read"));
        assert!(!static_has_permission("owner", "member", "read"));
    }

    #[test]
    fn dynamic_and_validation() {
        assert!(dynamic_has_permission(
            r#"{"member":["create"]}"#,
            "member",
            "create"
        ));
        assert!(!dynamic_has_permission(
            r#"{"member":["create"]}"#,
            "member",
            "delete"
        ));
        assert!(!dynamic_has_permission("not json", "member", "create"));
        assert!(validate_permission_map(&json!({"ac":["read"]})).is_ok());
        assert!(validate_permission_map(&json!({"nope":["read"]})).is_err());
        assert!(validate_permission_map(&json!({"ac":["fly"]})).is_err());
        assert!(validate_permission_map(&json!(["ac"])).is_err());
        assert_eq!(INVITATION_TTL_SECS, 172_800);
        assert!(is_owner("admin,owner"));
        assert!(!is_owner("admin"));
    }
}
