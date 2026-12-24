//! Central session shapes + role mapping — Node
//! `auth/central-auth.client.ts` (main `69d487c`).

use serde::Deserialize;

fn null_as_default<'de, D>(d: D) -> Result<String, D::Error>
where
    D: serde::Deserializer<'de>,
{
    Ok(Option::<String>::deserialize(d)?.unwrap_or_default())
}

/// Backend role (Node `UserRole`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum UserRole {
    /// Org owner.
    Superadmin,
    /// Org admin.
    Admin,
    /// POS cashier.
    Cashier,
    /// Packing assistant.
    PackingAssistant,
    /// Employee.
    Employee,
    /// Storefront customer (never an org member).
    Customer,
}

impl UserRole {
    /// Node wire string.
    pub fn as_str(&self) -> &'static str {
        match self {
            Self::Superadmin => "superadmin",
            Self::Admin => "admin",
            Self::Cashier => "cashier",
            Self::PackingAssistant => "packing_assistant",
            Self::Employee => "employee",
            Self::Customer => "customer",
        }
    }
    /// Staff = any role except customer (catalog `isStaffUser`).
    pub fn is_staff(&self) -> bool {
        !matches!(self, Self::Customer)
    }
}

/// Org role → backend role (`ORG_ROLE_TO_USER_ROLE`); None = unknown.
pub fn map_org_role(org_role: &str) -> Option<UserRole> {
    // BA comma multi-roles: highest known role wins.
    for known in ["owner", "admin", "cashier", "packing_assistant", "employee"] {
        if org_role.split(',').any(|r| r.trim() == known) {
            return map_org_role(known);
        }
    }
    match org_role {
        "owner" => Some(UserRole::Superadmin),
        "admin" => Some(UserRole::Admin),
        "cashier" => Some(UserRole::Cashier),
        "packing_assistant" => Some(UserRole::PackingAssistant),
        "employee" => Some(UserRole::Employee),
        _ => None,
    }
}

/// Backend role → org role; customer/unknown = None.
pub fn map_user_role(role: &str) -> Option<&'static str> {
    match role {
        "superadmin" => Some("owner"),
        "admin" => Some("admin"),
        "cashier" => Some("cashier"),
        "packing_assistant" => Some("packing_assistant"),
        "employee" => Some("employee"),
        _ => None,
    }
}

/// `get-session` session object (fields the guard depends on).
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CentralSessionData {
    /// Session id.
    pub id: String,
    /// Central user id.
    pub user_id: String,
    /// Expiry (ISO string as BA sends it).
    pub expires_at: String,
    /// Active org — NOT a membership gate.
    #[serde(default)]
    pub active_organization_id: Option<String>,
    /// Operator central user id when impersonated.
    #[serde(default)]
    pub impersonated_by: Option<String>,
}

/// `get-session` user object.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CentralUser {
    /// Central user id.
    pub id: String,
    /// Email (null-tolerant: BA may send null).
    #[serde(default, deserialize_with = "null_as_default")]
    pub email: String,
    /// Email verified flag.
    #[serde(default)]
    pub email_verified: bool,
    /// Display name (null-tolerant: BA may send null).
    #[serde(default, deserialize_with = "null_as_default")]
    pub name: String,
    /// BA admin-plugin role, when present.
    #[serde(default)]
    pub role: Option<String>,
    /// Console platform role, when present.
    #[serde(default)]
    pub platform_role: Option<String>,
    /// TOTP enabled (console `/auth/me` reads it).
    #[serde(default)]
    pub two_factor_enabled: Option<bool>,
}

/// Verified central session (`{session, user}`).
#[derive(Debug, Clone, Deserialize)]
pub struct CentralSession {
    /// Session object.
    pub session: CentralSessionData,
    /// User object.
    pub user: CentralUser,
}

/// One org from `organization/list`.
#[derive(Debug, Clone, Deserialize)]
pub struct CentralOrganization {
    /// Org id (= tenant id for tenant orgs).
    pub id: String,
    /// Org slug.
    #[serde(default)]
    pub slug: Option<String>,
    /// Org name.
    #[serde(default)]
    pub name: Option<String>,
}

/// Extract the session-token cookie value (Node
/// `sessionTokenFromCookie`): `__Secure-` or plain
/// `better-auth.session_token`, percent-decoded. `session_data`
/// alone never authenticates — no token means no upstream call.
pub fn session_token_from_cookie(cookie: Option<&str>) -> Option<String> {
    let cookie = cookie?;
    for part in cookie.split(';') {
        let trimmed = part.trim();
        for prefix in [
            "__Secure-better-auth.session_token=",
            "better-auth.session_token=",
        ] {
            if let Some(rest) = trimmed.strip_prefix(prefix) {
                let value = rest.split('=').next().unwrap_or("");
                return Some(percent_decode(value));
            }
        }
    }
    None
}

/// `decodeURIComponent` equivalent for cookie values; malformed
/// escapes pass through unchanged (Node would throw URIError —
/// the guard then fails; here the token simply will not verify).
fn percent_decode(value: &str) -> String {
    let bytes = value.as_bytes();
    let mut out: Vec<u8> = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%'
            && i + 2 < bytes.len()
            && let (Some(h), Some(l)) = (hex_val(bytes[i + 1]), hex_val(bytes[i + 2]))
        {
            out.push(h * 16 + l);
            i += 3;
        } else {
            out.push(bytes[i]);
            i += 1;
        }
    }
    String::from_utf8_lossy(&out).into_owned()
}

fn hex_val(b: u8) -> Option<u8> {
    match b {
        b'0'..=b'9' => Some(b - b'0'),
        b'a'..=b'f' => Some(b - b'a' + 10),
        b'A'..=b'F' => Some(b - b'A' + 10),
        _ => None,
    }
}
