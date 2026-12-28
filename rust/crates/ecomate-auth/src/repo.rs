//! SQLx repo over `ecomate_auth` — same tables, no DDL (AUTH-DESIGN §2).
//! All values parameter-bound; identifiers quoted camelCase.

use sqlx::PgPool;
use time::OffsetDateTime;

use crate::model::{MemberRow, OrgRow, SessionRow, UserRow};

pub(crate) const USER_COLS: &str = "id, name, email, \"emailVerified\", image, \"createdAt\"::timestamptz AS \"createdAt\", \"updatedAt\"::timestamptz AS \"updatedAt\", \
    \"twoFactorEnabled\", \"phoneNumber\", \"phoneNumberVerified\", \"platformRole\", role, \
    banned, \"banReason\", \"banExpires\"::timestamptz AS \"banExpires\"";
const SESSION_COLS: &str = "id, \"expiresAt\"::timestamptz AS \"expiresAt\", token, \"createdAt\"::timestamptz AS \"createdAt\", \"updatedAt\"::timestamptz AS \"updatedAt\", \"ipAddress\", \
    \"userAgent\", \"userId\", \"activeOrganizationId\", \"impersonatedBy\"";

/// Find user by email, case-insensitive (BA lowercases on write;
/// mixed-case login corpus item AUTH-DESIGN §12).
pub async fn user_by_email(pool: &PgPool, email: &str) -> sqlx::Result<Option<UserRow>> {
    sqlx::query_as(sqlx::AssertSqlSafe(format!(
        "SELECT {USER_COLS} FROM \"user\" WHERE lower(email) = lower($1) LIMIT 1"
    )))
    .bind(email)
    .fetch_optional(pool)
    .await
}

/// Find user by id.
pub async fn user_by_id(pool: &PgPool, id: &str) -> sqlx::Result<Option<UserRow>> {
    sqlx::query_as(sqlx::AssertSqlSafe(format!(
        "SELECT {USER_COLS} FROM \"user\" WHERE id = $1"
    )))
    .bind(id)
    .fetch_optional(pool)
    .await
}

/// Find user by exact phone number.
pub async fn user_by_phone(pool: &PgPool, phone: &str) -> sqlx::Result<Option<UserRow>> {
    sqlx::query_as(sqlx::AssertSqlSafe(format!(
        "SELECT {USER_COLS} FROM \"user\" WHERE \"phoneNumber\" = $1 LIMIT 1"
    )))
    .bind(phone)
    .fetch_optional(pool)
    .await
}

/// Credential password hash for a user (`account` providerId credential).
pub async fn credential_hash(pool: &PgPool, user_id: &str) -> sqlx::Result<Option<String>> {
    let row: Option<(Option<String>,)> = sqlx::query_as(
        "SELECT password FROM account WHERE \"userId\" = $1 AND \"providerId\" = 'credential' \
         ORDER BY \"createdAt\" ASC LIMIT 1",
    )
    .bind(user_id)
    .fetch_optional(pool)
    .await?;
    Ok(row.and_then(|(p,)| p))
}

/// Whether any account row exists for the user (H4 guard).
pub async fn has_any_account(pool: &PgPool, user_id: &str) -> sqlx::Result<bool> {
    let row: (bool,) = sqlx::query_as("SELECT EXISTS(SELECT 1 FROM account WHERE \"userId\" = $1)")
        .bind(user_id)
        .fetch_one(pool)
        .await?;
    Ok(row.0)
}

/// Update credential password hash (reset flow); inserts if missing.
pub async fn set_credential_password(
    pool: &PgPool,
    user_id: &str,
    hash: &str,
    now: OffsetDateTime,
) -> sqlx::Result<()> {
    let updated = sqlx::query(
        "UPDATE account SET password = $1, \"updatedAt\" = $2 \
         WHERE \"userId\" = $3 AND \"providerId\" = 'credential'",
    )
    .bind(hash)
    .bind(now)
    .bind(user_id)
    .execute(pool)
    .await?;
    if updated.rows_affected() == 0 {
        sqlx::query(
            "INSERT INTO account (id, \"accountId\", \"providerId\", \"userId\", password, \
             \"createdAt\", \"updatedAt\") VALUES ($1, $2, 'credential', $2, $3, $4, $4)",
        )
        .bind(crate::formats::generate_id(32))
        .bind(user_id)
        .bind(hash)
        .bind(now)
        .execute(pool)
        .await?;
    }
    Ok(())
}

/// Insert a session row.
pub async fn insert_session(pool: &PgPool, s: &SessionRow) -> sqlx::Result<()> {
    sqlx::query(
        "INSERT INTO session (id, \"expiresAt\", token, \"createdAt\", \"updatedAt\", \
         \"ipAddress\", \"userAgent\", \"userId\", \"activeOrganizationId\", \"impersonatedBy\") \
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)",
    )
    .bind(&s.id)
    .bind(s.expires_at)
    .bind(&s.token)
    .bind(s.created_at)
    .bind(s.updated_at)
    .bind(&s.ip_address)
    .bind(&s.user_agent)
    .bind(&s.user_id)
    .bind(&s.active_organization_id)
    .bind(&s.impersonated_by)
    .execute(pool)
    .await?;
    Ok(())
}

/// Session by token.
pub async fn session_by_token(pool: &PgPool, token: &str) -> sqlx::Result<Option<SessionRow>> {
    sqlx::query_as(sqlx::AssertSqlSafe(format!(
        "SELECT {SESSION_COLS} FROM session WHERE token = $1"
    )))
    .bind(token)
    .fetch_optional(pool)
    .await
}

/// Sliding refresh: extend expiry + updatedAt.
pub async fn refresh_session(
    pool: &PgPool,
    id: &str,
    expires_at: OffsetDateTime,
    now: OffsetDateTime,
) -> sqlx::Result<()> {
    sqlx::query("UPDATE session SET \"expiresAt\" = $1, \"updatedAt\" = $2 WHERE id = $3")
        .bind(expires_at)
        .bind(now)
        .bind(id)
        .execute(pool)
        .await?;
    Ok(())
}

/// Delete session by token; returns rows removed.
pub async fn delete_session_by_token(pool: &PgPool, token: &str) -> sqlx::Result<u64> {
    let r = sqlx::query("DELETE FROM session WHERE token = $1")
        .bind(token)
        .execute(pool)
        .await?;
    Ok(r.rows_affected())
}

/// Delete all sessions of a user (reset / revoke-sessions).
pub async fn delete_user_sessions(pool: &PgPool, user_id: &str) -> sqlx::Result<u64> {
    let r = sqlx::query("DELETE FROM session WHERE \"userId\" = $1")
        .bind(user_id)
        .execute(pool)
        .await?;
    Ok(r.rows_affected())
}

/// Delete other sessions of a user.
pub async fn delete_other_sessions(
    pool: &PgPool,
    user_id: &str,
    keep_token: &str,
) -> sqlx::Result<u64> {
    let r = sqlx::query("DELETE FROM session WHERE \"userId\" = $1 AND token <> $2")
        .bind(user_id)
        .bind(keep_token)
        .execute(pool)
        .await?;
    Ok(r.rows_affected())
}

/// List a user's sessions, newest first.
pub async fn list_sessions(pool: &PgPool, user_id: &str) -> sqlx::Result<Vec<SessionRow>> {
    sqlx::query_as(sqlx::AssertSqlSafe(format!(
        "SELECT {SESSION_COLS} FROM session WHERE \"userId\" = $1 AND \"expiresAt\" > now() ORDER BY \"createdAt\" DESC"
    )))
    .bind(user_id)
    .fetch_all(pool)
    .await
}

/// Set active organization on a session.
pub async fn set_active_org(
    pool: &PgPool,
    token: &str,
    org_id: Option<&str>,
    now: OffsetDateTime,
) -> sqlx::Result<()> {
    sqlx::query(
        "UPDATE session SET \"activeOrganizationId\" = $1, \"updatedAt\" = $2 WHERE token = $3",
    )
    .bind(org_id)
    .bind(now)
    .bind(token)
    .execute(pool)
    .await?;
    Ok(())
}

/// Verification row.
#[derive(Debug, Clone, sqlx::FromRow)]
pub struct VerificationRow {
    /// id
    pub id: String,
    /// identifier
    pub identifier: String,
    /// value
    pub value: String,
    /// expiresAt
    #[sqlx(rename = "expiresAt")]
    pub expires_at: OffsetDateTime,
    /// createdAt
    #[sqlx(rename = "createdAt")]
    pub created_at: OffsetDateTime,
}

/// Latest verification row for an identifier.
pub async fn verification_by_identifier(
    pool: &PgPool,
    identifier: &str,
) -> sqlx::Result<Option<VerificationRow>> {
    sqlx::query_as(
        "SELECT id, identifier, value, \"expiresAt\"::timestamptz AS \"expiresAt\", \"createdAt\"::timestamptz AS \"createdAt\" FROM verification \
         WHERE identifier = $1 ORDER BY \"createdAt\" DESC LIMIT 1",
    )
    .bind(identifier)
    .fetch_optional(pool)
    .await
}

/// Replace verification rows for an identifier (rotate-on-resend).
pub async fn replace_verification(
    pool: &PgPool,
    identifier: &str,
    value: &str,
    expires_at: OffsetDateTime,
    now: OffsetDateTime,
) -> sqlx::Result<()> {
    let mut tx = pool.begin().await?;
    sqlx::query("DELETE FROM verification WHERE identifier = $1")
        .bind(identifier)
        .execute(&mut *tx)
        .await?;
    sqlx::query(
        "INSERT INTO verification (id, identifier, value, \"expiresAt\", \"createdAt\", \"updatedAt\") \
         VALUES ($1,$2,$3,$4,$5,$5)",
    )
    .bind(crate::formats::generate_id(32))
    .bind(identifier)
    .bind(value)
    .bind(expires_at)
    .bind(now)
    .execute(&mut *tx)
    .await?;
    tx.commit().await
}

/// Update verification value (attempt counter write-back).
pub async fn update_verification_value(
    pool: &PgPool,
    id: &str,
    value: &str,
    now: OffsetDateTime,
) -> sqlx::Result<()> {
    sqlx::query("UPDATE verification SET value = $1, \"updatedAt\" = $2 WHERE id = $3")
        .bind(value)
        .bind(now)
        .bind(id)
        .execute(pool)
        .await?;
    Ok(())
}

/// Delete verification row by id (consume).
pub async fn delete_verification(pool: &PgPool, id: &str) -> sqlx::Result<()> {
    sqlx::query("DELETE FROM verification WHERE id = $1")
        .bind(id)
        .execute(pool)
        .await?;
    Ok(())
}

/// Delete verification rows by identifier.
pub async fn delete_verification_by_identifier(
    pool: &PgPool,
    identifier: &str,
) -> sqlx::Result<()> {
    sqlx::query("DELETE FROM verification WHERE identifier = $1")
        .bind(identifier)
        .execute(pool)
        .await?;
    Ok(())
}

/// Lockout row.
#[derive(Debug, Clone, sqlx::FromRow)]
pub struct LockoutRow {
    /// failedAttempts
    #[sqlx(rename = "failedAttempts")]
    pub failed_attempts: i32,
    /// lockoutUntil
    #[sqlx(rename = "lockoutUntil")]
    pub lockout_until: Option<OffsetDateTime>,
}

/// Find lockout by lower-cased email.
pub async fn lockout_by_email(pool: &PgPool, email: &str) -> sqlx::Result<Option<LockoutRow>> {
    sqlx::query_as(
        "SELECT \"failedAttempts\", \"lockoutUntil\"::timestamptz AS \"lockoutUntil\" FROM login_lockout WHERE email = $1",
    )
    .bind(email)
    .fetch_optional(pool)
    .await
}

/// Upsert lockout row.
pub async fn upsert_lockout(
    pool: &PgPool,
    email: &str,
    attempts: i32,
    until: Option<OffsetDateTime>,
    now: OffsetDateTime,
) -> sqlx::Result<()> {
    sqlx::query(
        "INSERT INTO login_lockout (email, \"failedAttempts\", \"lockoutUntil\", \"updatedAt\") \
         VALUES ($1,$2,$3,$4) ON CONFLICT (email) DO UPDATE SET \
         \"failedAttempts\" = EXCLUDED.\"failedAttempts\", \
         \"lockoutUntil\" = EXCLUDED.\"lockoutUntil\", \"updatedAt\" = EXCLUDED.\"updatedAt\"",
    )
    .bind(email)
    .bind(attempts)
    .bind(until)
    .bind(now)
    .execute(pool)
    .await?;
    Ok(())
}

/// Clear lockout after success.
pub async fn delete_lockout(pool: &PgPool, email: &str) -> sqlx::Result<()> {
    sqlx::query("DELETE FROM login_lockout WHERE email = $1")
        .bind(email)
        .execute(pool)
        .await?;
    Ok(())
}

/// Member role for (org, user) — internal membership contract.
pub async fn membership_role(
    pool: &PgPool,
    org_id: &str,
    user_id: &str,
) -> sqlx::Result<Option<String>> {
    let row: Option<(String,)> = sqlx::query_as(
        "SELECT role FROM member WHERE \"organizationId\" = $1 AND \"userId\" = $2 LIMIT 1",
    )
    .bind(org_id)
    .bind(user_id)
    .fetch_optional(pool)
    .await?;
    Ok(row.map(|(r,)| r))
}

/// All members of an org.
pub async fn list_members(pool: &PgPool, org_id: &str) -> sqlx::Result<Vec<MemberRow>> {
    sqlx::query_as(
        "SELECT id, \"organizationId\", \"userId\", role, \"createdAt\"::timestamptz AS \"createdAt\" FROM member \
         WHERE \"organizationId\" = $1 ORDER BY \"createdAt\" ASC",
    )
    .bind(org_id)
    .fetch_all(pool)
    .await
}

/// Organizations a user belongs to.
pub async fn list_user_orgs(pool: &PgPool, user_id: &str) -> sqlx::Result<Vec<OrgRow>> {
    sqlx::query_as(
        "SELECT o.id, o.name, o.slug, o.logo, o.\"createdAt\"::timestamptz AS \"createdAt\", o.metadata \
         FROM organization o JOIN member m ON m.\"organizationId\" = o.id \
         WHERE m.\"userId\" = $1 \
           AND m.role ~ '(^|,)[[:space:]]*(owner|admin|cashier|packing_assistant|employee)[[:space:]]*(,|$)' \
         ORDER BY o.\"createdAt\" ASC",
    )
    .bind(user_id)
    .fetch_all(pool)
    .await
}

/// Organization by id.
pub async fn org_by_id(pool: &PgPool, id: &str) -> sqlx::Result<Option<OrgRow>> {
    sqlx::query_as(
        "SELECT id, name, slug, logo, \"createdAt\"::timestamptz AS \"createdAt\", metadata FROM organization WHERE id = $1",
    )
    .bind(id)
    .fetch_optional(pool)
    .await
}

/// Mark email verified.
pub async fn mark_email_verified(
    pool: &PgPool,
    user_id: &str,
    now: OffsetDateTime,
) -> sqlx::Result<()> {
    sqlx::query("UPDATE \"user\" SET \"emailVerified\" = true, \"updatedAt\" = $1 WHERE id = $2")
        .bind(now)
        .bind(user_id)
        .execute(pool)
        .await?;
    Ok(())
}

/// Mark phone verified.
pub async fn mark_phone_verified(
    pool: &PgPool,
    user_id: &str,
    now: OffsetDateTime,
) -> sqlx::Result<()> {
    sqlx::query(
        "UPDATE \"user\" SET \"phoneNumberVerified\" = true, \"updatedAt\" = $1 WHERE id = $2",
    )
    .bind(now)
    .bind(user_id)
    .execute(pool)
    .await?;
    Ok(())
}

/// Insert user + credential account in one tx (sign-up/email).
/// platformRole is never written here (input:false + hook strip).
#[allow(clippy::too_many_arguments)]
pub async fn insert_user_with_credential(
    pool: &PgPool,
    id: &str,
    name: &str,
    email: &str,
    image: Option<&str>,
    password_hash: &str,
    now: OffsetDateTime,
) -> sqlx::Result<()> {
    let mut tx = pool.begin().await?;
    sqlx::query(
        "INSERT INTO \"user\" (id, name, email, \"emailVerified\", image, \"createdAt\", \"updatedAt\") \
         VALUES ($1,$2,$3,false,$4,$5,$5)",
    )
    .bind(id)
    .bind(name)
    .bind(email)
    .bind(image)
    .bind(now)
    .execute(&mut *tx)
    .await?;
    sqlx::query(
        "INSERT INTO account (id, \"accountId\", \"providerId\", \"userId\", password, \
         \"createdAt\", \"updatedAt\") VALUES ($1,$2,'credential',$2,$3,$4,$4)",
    )
    .bind(crate::formats::generate_id(32))
    .bind(id)
    .bind(password_hash)
    .bind(now)
    .execute(&mut *tx)
    .await?;
    tx.commit().await
}

/// Update a user's email + verified flag (change-email flows).
pub async fn update_user_email(
    pool: &PgPool,
    user_id: &str,
    email: &str,
    email_verified: bool,
    now: OffsetDateTime,
) -> sqlx::Result<()> {
    sqlx::query(
        "UPDATE \"user\" SET email = $1, \"emailVerified\" = $2, \"updatedAt\" = $3 WHERE id = $4",
    )
    .bind(email)
    .bind(email_verified)
    .bind(now)
    .bind(user_id)
    .execute(pool)
    .await?;
    Ok(())
}

/// Set `twoFactorEnabled` on the user row.
pub async fn set_two_factor_enabled(
    pool: &PgPool,
    user_id: &str,
    enabled: bool,
    now: OffsetDateTime,
) -> sqlx::Result<()> {
    sqlx::query("UPDATE \"user\" SET \"twoFactorEnabled\" = $1, \"updatedAt\" = $2 WHERE id = $3")
        .bind(enabled)
        .bind(now)
        .bind(user_id)
        .execute(pool)
        .await?;
    Ok(())
}

pub use crate::repo_admin::*;
pub use crate::repo_oauth::*;
pub use crate::repo_two_factor::*;

/// Better Auth + service tables in `ecomate_auth` (AUTH-DESIGN §2,
/// Drizzle map of live DDL). Table names are lowercase/camelCase
/// exactly as created — `"user"`, never tenant-DB `"User"`.
pub const AUTH_TABLES: [&str; 12] = [
    "user",
    "session",
    "account",
    "verification",
    "organization",
    "organizationRole",
    "member",
    "invitation",
    "twoFactor",
    "login_lockout",
    "impersonation_handoff",
    "social_handoff",
];

/// Boot self-check: which database the auth pool actually reached
/// and which BA tables are missing there. A wrong `AUTH_DB_URL`
/// (tenant/platform DB) otherwise surfaces only as scattered
/// `relation "user" does not exist` request errors
/// (2026-12-24 staging). Returns (database, missing tables).
pub async fn verify_auth_schema(pool: &PgPool) -> sqlx::Result<(String, Vec<&'static str>)> {
    let (database,): (String,) = sqlx::query_as("SELECT current_database()")
        .fetch_one(pool)
        .await?;
    let mut missing = Vec::new();
    for table in AUTH_TABLES {
        let (found,): (Option<String>,) = sqlx::query_as("SELECT to_regclass($1)::text")
            .bind(format!("\"{table}\""))
            .fetch_one(pool)
            .await?;
        if found.is_none() {
            missing.push(table);
        }
    }
    Ok((database, missing))
}

/// Bulk real activity for user lists (residual sweep lane B):
/// `twoFactorEnabled` from the user row, `lastActiveAt` =
/// max(session.updatedAt) — the sliding-refresh touch, so last
/// sign-in/refresh, never a page view. No session row (revoked/
/// never signed in) = NULL, never a fabricated time. Matched by
/// id OR lowercased email (social-session id drift).
pub async fn users_activity(
    pool: &PgPool,
    ids: &[String],
    emails: &[String],
) -> sqlx::Result<Vec<(String, String, bool, Option<String>)>> {
    sqlx::query_as(
        r#"SELECT u.id::text, COALESCE(u.email, ''),
                  COALESCE(u."twoFactorEnabled", false),
                  to_char(max(s."updatedAt")::timestamptz AT TIME ZONE 'UTC',
                          'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
           FROM "user" u
           LEFT JOIN session s ON s."userId" = u.id
           WHERE u.id::text = ANY($1) OR lower(COALESCE(u.email, '')) = ANY($2)
           GROUP BY u.id, u.email, u."twoFactorEnabled""#,
    )
    .bind(ids)
    .bind(emails)
    .fetch_all(pool)
    .await
}
