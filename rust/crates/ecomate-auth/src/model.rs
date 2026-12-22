//! Row models for `ecomate_auth` (AUTH-DESIGN §2) + BA JSON shapes.
//! Column names are camelCase in DDL; quoted in SQL.

use serde_json::{Value, json};
use time::OffsetDateTime;
use time::format_description::well_known::Rfc3339;

/// ISO-8601 UTC with millis, JS `Date.toISOString()` shape.
pub fn iso_ms(t: OffsetDateTime) -> String {
    let t = t.to_offset(time::UtcOffset::UTC);
    let base = t.format(&Rfc3339).unwrap_or_default();
    // Rfc3339 gives +00:00 and variable fraction; normalize to .mmmZ.
    let millis = t.millisecond();
    match base.split_once('.') {
        Some((head, _)) => format!("{head}.{millis:03}Z"),
        None => {
            let head = base.trim_end_matches("+00:00").trim_end_matches('Z');
            format!("{head}.{millis:03}Z")
        }
    }
}

/// `user` row (subset BA exposes + policy fields).
#[derive(Debug, Clone, sqlx::FromRow)]
pub struct UserRow {
    /// id
    pub id: String,
    /// name
    pub name: String,
    /// email
    pub email: String,
    /// emailVerified
    #[sqlx(rename = "emailVerified")]
    pub email_verified: bool,
    /// image
    pub image: Option<String>,
    /// createdAt
    #[sqlx(rename = "createdAt")]
    pub created_at: OffsetDateTime,
    /// updatedAt
    #[sqlx(rename = "updatedAt")]
    pub updated_at: OffsetDateTime,
    /// twoFactorEnabled
    #[sqlx(rename = "twoFactorEnabled")]
    pub two_factor_enabled: Option<bool>,
    /// phoneNumber
    #[sqlx(rename = "phoneNumber")]
    pub phone_number: Option<String>,
    /// phoneNumberVerified
    #[sqlx(rename = "phoneNumberVerified")]
    pub phone_number_verified: Option<bool>,
    /// platformRole (input:false)
    #[sqlx(rename = "platformRole")]
    pub platform_role: Option<String>,
    /// role (admin plugin)
    pub role: Option<String>,
    /// banned
    pub banned: Option<bool>,
    /// banReason
    #[sqlx(rename = "banReason")]
    pub ban_reason: Option<String>,
    /// banExpires
    #[sqlx(rename = "banExpires")]
    pub ban_expires: Option<OffsetDateTime>,
}

impl UserRow {
    /// BA user JSON (get-session / sign-in response).
    pub fn to_json(&self) -> Value {
        json!({
            "id": self.id,
            "name": self.name,
            "email": self.email,
            "emailVerified": self.email_verified,
            "image": self.image,
            "createdAt": iso_ms(self.created_at),
            "updatedAt": iso_ms(self.updated_at),
            "twoFactorEnabled": self.two_factor_enabled.unwrap_or(false),
            "phoneNumber": self.phone_number,
            "phoneNumberVerified": self.phone_number_verified,
            "platformRole": self.platform_role,
            "role": self.role,
            "banned": self.banned,
            "banReason": self.ban_reason,
            "banExpires": self.ban_expires.map(iso_ms),
        })
    }

    /// Currently banned (banExpires in future or null with banned).
    pub fn is_banned(&self, now: OffsetDateTime) -> bool {
        self.banned.unwrap_or(false) && self.ban_expires.map(|e| e > now).unwrap_or(true)
    }
}

/// `session` row.
#[derive(Debug, Clone, sqlx::FromRow)]
pub struct SessionRow {
    /// id
    pub id: String,
    /// expiresAt
    #[sqlx(rename = "expiresAt")]
    pub expires_at: OffsetDateTime,
    /// token (plaintext at rest)
    pub token: String,
    /// createdAt
    #[sqlx(rename = "createdAt")]
    pub created_at: OffsetDateTime,
    /// updatedAt
    #[sqlx(rename = "updatedAt")]
    pub updated_at: OffsetDateTime,
    /// ipAddress
    #[sqlx(rename = "ipAddress")]
    pub ip_address: Option<String>,
    /// userAgent
    #[sqlx(rename = "userAgent")]
    pub user_agent: Option<String>,
    /// userId
    #[sqlx(rename = "userId")]
    pub user_id: String,
    /// activeOrganizationId
    #[sqlx(rename = "activeOrganizationId")]
    pub active_organization_id: Option<String>,
    /// impersonatedBy
    #[sqlx(rename = "impersonatedBy")]
    pub impersonated_by: Option<String>,
}

impl SessionRow {
    /// BA session JSON.
    pub fn to_json(&self) -> Value {
        json!({
            "id": self.id,
            "expiresAt": iso_ms(self.expires_at),
            "token": self.token,
            "createdAt": iso_ms(self.created_at),
            "updatedAt": iso_ms(self.updated_at),
            "ipAddress": self.ip_address,
            "userAgent": self.user_agent,
            "userId": self.user_id,
            "activeOrganizationId": self.active_organization_id,
            "impersonatedBy": self.impersonated_by,
        })
    }
}

/// `organization` row.
#[derive(Debug, Clone, sqlx::FromRow)]
pub struct OrgRow {
    /// id
    pub id: String,
    /// name
    pub name: String,
    /// slug
    pub slug: Option<String>,
    /// logo
    pub logo: Option<String>,
    /// createdAt
    #[sqlx(rename = "createdAt")]
    pub created_at: OffsetDateTime,
    /// metadata
    pub metadata: Option<String>,
}

impl OrgRow {
    /// BA organization JSON.
    pub fn to_json(&self) -> Value {
        json!({
            "id": self.id,
            "name": self.name,
            "slug": self.slug,
            "logo": self.logo,
            "createdAt": iso_ms(self.created_at),
            "metadata": self.metadata,
        })
    }
}

/// `member` row.
#[derive(Debug, Clone, sqlx::FromRow)]
pub struct MemberRow {
    /// id
    pub id: String,
    /// organizationId
    #[sqlx(rename = "organizationId")]
    pub organization_id: String,
    /// userId
    #[sqlx(rename = "userId")]
    pub user_id: String,
    /// role
    pub role: String,
    /// createdAt
    #[sqlx(rename = "createdAt")]
    pub created_at: OffsetDateTime,
}

impl MemberRow {
    /// BA member JSON.
    pub fn to_json(&self) -> Value {
        json!({
            "id": self.id,
            "organizationId": self.organization_id,
            "userId": self.user_id,
            "role": self.role,
            "createdAt": iso_ms(self.created_at),
        })
    }
}

/// `twoFactor` row (plugin schema; secret/backupCodes encrypted).
#[derive(Debug, Clone, sqlx::FromRow)]
pub struct TwoFactorRow {
    /// id
    pub id: String,
    /// secret (symmetric-encrypted)
    pub secret: String,
    /// backupCodes (symmetric-encrypted JSON array)
    #[sqlx(rename = "backupCodes")]
    pub backup_codes: String,
    /// userId
    #[sqlx(rename = "userId")]
    pub user_id: String,
    /// verified (false until first successful verify-totp)
    pub verified: Option<bool>,
    /// failedVerificationCount (account lockout)
    #[sqlx(rename = "failedVerificationCount")]
    pub failed_verification_count: Option<i32>,
    /// lockedUntil
    #[sqlx(rename = "lockedUntil")]
    pub locked_until: Option<OffsetDateTime>,
}
