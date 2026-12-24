//! Auth-me pure rules: platform role vocabulary + own-profile /
//! change-password DTO validation. Passwords are validated for
//! shape only here; verify+hash happen in central Better Auth
//! (repo spec: never a local hash), values never logged/returned.

use serde_json::Value;

use crate::error::ApiError;
use ecomate_core::error::HttpError;

/// Known platform roles (Node roles.decorator / matrix).
#[allow(dead_code)]
pub const PLATFORM_ROLES: [&str; 4] = ["SUPERADMIN", "BILLING", "SUPPORT", "READONLY"];

/// Role allowlist.
#[allow(dead_code)]
pub fn role_known(role: &str) -> bool {
    PLATFORM_ROLES.contains(&role)
}

/// Node PLATFORM_MIN_PASSWORD_LENGTH (operators dto parity).
pub const MIN_PASSWORD_LEN: usize = 12;

pub fn bad(m: impl Into<String>) -> ApiError {
    ApiError(HttpError::bad_request(m))
}

/// PATCH /api/auth/me fields (None = untouched).
#[derive(Debug, Default)]
pub struct MePatch {
    pub name: Option<String>,
    pub avatar_key: Option<Option<String>>,
    /// Console sends avatarAssetId (MediaAsset id); repo resolves
    /// to objectKey. Outer None = untouched, inner None = remove.
    pub avatar_asset_id: Option<Option<String>>,
}

pub fn parse_me_patch(body: &Value) -> Result<MePatch, ApiError> {
    if !body.is_object() {
        return Err(bad("body must be an object"));
    }
    // Email/role/status are central-auth / superadmin owned; a
    // differing value is refused loudly, never silently dropped.
    for key in ["role", "status"] {
        if body.get(key).is_some() {
            return Err(bad(format!("{key} cannot be changed here")));
        }
    }
    let name = match body.get("name") {
        None => None,
        Some(Value::String(s)) => {
            let s = s.trim().to_string();
            if s.is_empty() {
                return Err(bad("name should not be empty"));
            }
            if s.chars().count() > 200 {
                return Err(bad("name must be shorter than or equal to 200 characters"));
            }
            Some(s)
        }
        Some(_) => return Err(bad("name must be a string")),
    };
    let avatar_key = match body.get("avatarKey") {
        None => None,
        Some(Value::Null) => Some(None),
        Some(Value::String(s)) => {
            let s = s.trim().to_string();
            if s.len() > 512 {
                return Err(bad(
                    "avatarKey must be shorter than or equal to 512 characters",
                ));
            }
            Some(if s.is_empty() { None } else { Some(s) })
        }
        Some(_) => return Err(bad("avatarKey must be a string")),
    };
    let avatar_asset_id = match body.get("avatarAssetId") {
        None => None,
        Some(Value::Null) => Some(None),
        Some(Value::String(s)) if !s.trim().is_empty() => Some(Some(s.trim().to_string())),
        Some(_) => return Err(bad("avatarAssetId must be a string")),
    };
    Ok(MePatch {
        name,
        avatar_key,
        avatar_asset_id,
    })
}

/// Change-password DTO (current/new, aliases accepted).
pub struct ChangePassword {
    pub current: String,
    pub new: String,
    pub revoke_other_sessions: bool,
}

pub fn parse_change_password(body: &Value) -> Result<ChangePassword, ApiError> {
    let pick = |keys: &[&str]| -> Option<String> {
        keys.iter()
            .find_map(|k| body.get(k).and_then(Value::as_str).map(str::to_string))
    };
    let current = pick(&["currentPassword", "oldPassword"])
        .filter(|s| !s.is_empty())
        .ok_or_else(|| bad("currentPassword should not be empty"))?;
    let new =
        pick(&["newPassword", "password"]).ok_or_else(|| bad("newPassword should not be empty"))?;
    let n = new.chars().count();
    if n < MIN_PASSWORD_LEN {
        return Err(bad(format!(
            "newPassword must be longer than or equal to {MIN_PASSWORD_LEN} characters"
        )));
    }
    if n > 200 {
        return Err(bad(
            "newPassword must be shorter than or equal to 200 characters",
        ));
    }
    if new == current {
        return Err(bad("newPassword must be different from currentPassword"));
    }
    let revoke_other_sessions = match body.get("revokeOtherSessions") {
        None => true,
        Some(Value::Bool(b)) => *b,
        Some(_) => return Err(bad("revokeOtherSessions must be a boolean value")),
    };
    Ok(ChangePassword {
        current,
        new,
        revoke_other_sessions,
    })
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn roles() {
        assert!(role_known("READONLY"));
        assert!(!role_known("ADMIN"));
    }

    #[test]
    fn change_password_rules() {
        let ok = parse_change_password(&json!({
            "currentPassword": "old-password-1",
            "newPassword": "new-password-12"
        }))
        .unwrap();
        assert!(ok.revoke_other_sessions);
        assert!(
            parse_change_password(&json!({
                "currentPassword": "x", "newPassword": "short"
            }))
            .is_err()
        );
        assert!(
            parse_change_password(&json!({
                "currentPassword": "same-password-1",
                "newPassword": "same-password-1"
            }))
            .is_err()
        );
    }

    #[test]
    fn me_patch_guards() {
        assert!(parse_me_patch(&json!({"role": "SUPERADMIN"})).is_err());
        assert_eq!(
            parse_me_patch(&json!({"name": " Boss "})).unwrap().name,
            Some("Boss".into())
        );
    }
}
